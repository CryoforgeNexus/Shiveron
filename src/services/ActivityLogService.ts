import { ChannelType, EmbedBuilder, PermissionFlagsBits, time } from 'discord.js';
import type { AuditLogEvent, Guild, GuildBasedChannel, TextChannel, User } from 'discord.js';
import type { I18N, Translator } from '../core/I18N.js';
import type { ShiveronLogger } from '../core/ShiveronLogger.js';
import type { GuildSettingsService } from './GuildSettingsService.js';
import {
	ACTIVITY_LOG_APPEARANCE,
	ACTIVITY_LOG_CHANNEL_SETTINGS,
	AUDIT_LOG_LOOKUP_LIMIT,
	AUDIT_LOG_LOOKUP_WINDOW_MS,
	DISCORD_EMBED_DESCRIPTION_MAX_LENGTH,
	type ActivityLogCategory,
} from '../utils/constants.js';
import { activityLogCodeBlock } from '../utils/discord/activityLogCodeBlock.js';

interface ActivityLogOptions {
	author?: Pick<User, 'displayName' | 'displayAvatarURL'> | null;
	sourceChannelId?: string;
	/** Audit log action and target used to name the member who caused the event. */
	audit?: { type: AuditLogEvent; targetId: string };
}

/** Sends localized guild activity records to configured Discord text channels. */
export class ActivityLogService {
	/**
	 * @param settings - Source of the current channel routes and guild locale.
	 * @param i18n - Translator factory for guild activity embeds.
	 * @param logger - Operational logger for delivery failures.
	 */
	public constructor(
		private readonly settings: GuildSettingsService,
		private readonly i18n: I18N,
		private readonly logger: Pick<ShiveronLogger, 'debug' | 'warn'>,
	) {}

	/**
	 * Checks whether a destination can receive embeds and, for message logs, is hidden from the default role.
	 * @param channel - The proposed destination.
	 * @param category - The activity category being routed.
	 * @returns Whether the channel is usable for the category.
	 */
	public canSendTo(
		channel: GuildBasedChannel | null | undefined,
		category: ActivityLogCategory,
	): channel is TextChannel {
		if (channel?.type !== ChannelType.GuildText || !channel.guild.members.me) {
			return false;
		}
		return (
			channel
				.permissionsFor(channel.guild.members.me)
				.has([
					PermissionFlagsBits.ViewChannel,
					PermissionFlagsBits.SendMessages,
					PermissionFlagsBits.EmbedLinks,
				]) &&
			(category !== 'messages' ||
				!channel.permissionsFor(channel.guild.roles.everyone).has(PermissionFlagsBits.ViewChannel))
		);
	}

	/**
	 * Builds and sends an activity record if the category is enabled. Delivery failures are isolated from the caller.
	 * @param guild - Guild that owns the activity and the destination.
	 * @param category - Configured activity category.
	 * @param event - Locale key suffix for the embed title.
	 * @param describe - Builds the embed description in the guild's locale.
	 * @param options - Member identity and original channel, when available.
	 */
	public async publish(
		guild: Guild,
		category: ActivityLogCategory,
		event: keyof typeof ACTIVITY_LOG_APPEARANCE,
		describe: (t: Translator) => string,
		{ author, sourceChannelId, audit }: ActivityLogOptions = {},
	): Promise<void> {
		try {
			const settings = await this.settings.getGuildSettingsById(guild.id);
			const destination = settings?.[ACTIVITY_LOG_CHANNEL_SETTINGS[category]];
			if (!settings || !destination) {
				return;
			}
			if (
				sourceChannelId &&
				Object.values(ACTIVITY_LOG_CHANNEL_SETTINGS).some((key) => settings[key] === sourceChannelId)
			) {
				return;
			}
			const channel = guild.channels.cache.get(destination);
			if (!this.canSendTo(channel, category)) {
				this.logger.debug(`Unavailable activity log destination ${destination} in guild ${guild.id}.`);
				return;
			}
			const t = this.i18n.getTranslator(settings.lang);
			const executor = audit ? await this.findExecutor(guild, audit.type, audit.targetId) : null;
			const body = describe(t);
			const description = executor
				? t('activity_log.detail.executor', { user: executor.id }) + '\n' + body
				: body;
			const [emoji, color] = ACTIVITY_LOG_APPEARANCE[event];
			const embed = new EmbedBuilder()
				.setTitle(`${emoji} ${t(`activity_log.event.${event}`)}`)
				.setColor(color)
				.setFooter({ text: guild.name })
				.setDescription(
					description.length > DISCORD_EMBED_DESCRIPTION_MAX_LENGTH
						? description.slice(0, DISCORD_EMBED_DESCRIPTION_MAX_LENGTH - 1) + '…'
						: description,
				)
				.setTimestamp();
			const header = author ?? executor;
			if (header) {
				embed.setAuthor({ name: header.displayName, iconURL: header.displayAvatarURL() });
			}
			await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
		} catch {
			// Discord error objects can include the outbound message body.
			this.logger.warn(`Could not publish ${event} activity in guild ${guild.id}.`);
		}
	}

	/**
	 * Finds who performed a recent audited action. Returns null when the bot lacks the View Audit Log permission, no matching entry is recent, or Discord rejects the lookup.
	 * @param guild - Guild whose audit log is read.
	 * @param type - Audit log action to look for.
	 * @param targetId - ID of the object the action was applied to.
	 * @returns The executing user, or null when unknown.
	 */
	private async findExecutor(guild: Guild, type: AuditLogEvent, targetId: string): Promise<User | null> {
		if (!guild.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;
		try {
			const logs = await guild.fetchAuditLogs({ type, limit: AUDIT_LOG_LOOKUP_LIMIT });
			const now = Date.now();
			const entry = logs.entries.find(
				(candidate) =>
					candidate.targetId === targetId && now - candidate.createdTimestamp <= AUDIT_LOG_LOOKUP_WINDOW_MS,
			);
			return entry?.executor && !entry.executor.partial ? entry.executor : null;
		} catch {
			this.logger.debug(`Could not read the audit log of guild ${guild.id}.`);
			return null;
		}
	}

	/**
	 * Records a completed moderation action with the requesting moderator and affected member.
	 * @param guild - Guild where the action occurred.
	 * @param action - Locale key suffix naming the action.
	 * @param moderator - Member who requested the action.
	 * @param targetId - Discord ID of the affected member.
	 * @param reason - Optional reason provided for the action.
	 */
	public async moderation(
		guild: Guild,
		action: 'ban' | 'kick' | 'warn' | 'auto_ban',
		moderator: Pick<User, 'id' | 'displayName' | 'displayAvatarURL'>,
		targetId: string,
		reason: string | null,
	): Promise<void> {
		await this.publish(
			guild,
			'moderation',
			action,
			(t) => {
				const details = t('activity_log.detail.moderation', { moderator: moderator.id, user: targetId });
				return reason
					? details + '\n' + t('activity_log.detail.reason', { reason: activityLogCodeBlock(reason) })
					: details;
			},
			{ author: moderator },
		);
	}

	/**
	 * Publishes an applied, changed or explicitly cleared member timeout.
	 * @param guild - Guild where Discord reported the timeout change.
	 * @param userId - ID of the affected member.
	 * @param until - New expiry or null for a cleared timeout.
	 * @param options - Available author, moderator and reason from the event.
	 */
	public async timeout(
		guild: Guild,
		userId: string,
		until: Date | null,
		options: ActivityLogOptions & { moderatorId?: string | null; reason?: string | null },
	): Promise<void> {
		const { moderatorId, reason } = options;
		await this.publish(
			guild,
			'moderation',
			until ? 'member_timeout' : 'member_timeout_removed',
			(t) => {
				const identity = moderatorId
					? t('activity_log.detail.moderation', { moderator: moderatorId, user: userId })
					: t('activity_log.detail.user', { user: userId });
				const details = [
					identity,
					until
						? t('activity_log.detail.timeout_until', { until: time(until) })
						: t('activity_log.detail.timeout_removed'),
				];
				if (reason) details.push(t('activity_log.detail.reason', { reason: activityLogCodeBlock(reason) }));
				return details.join('\n');
			},
			options,
		);
	}
}
