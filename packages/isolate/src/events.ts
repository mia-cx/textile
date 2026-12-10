// Discord's Gateway intents, and the dispatches workflows hear under them. Workers-safe: publishing
// on Cloudflare checks a workflow against these as bot hosts do.

/** Discord's Gateway intent bits, by discord.js's names. */
export const INTENT = {
  Guilds: 1 << 0,
  GuildMembers: 1 << 1,
  GuildModeration: 1 << 2,
  GuildExpressions: 1 << 3,
  GuildIntegrations: 1 << 4,
  GuildWebhooks: 1 << 5,
  GuildInvites: 1 << 6,
  GuildVoiceStates: 1 << 7,
  GuildPresences: 1 << 8,
  GuildMessages: 1 << 9,
  GuildMessageReactions: 1 << 10,
  GuildMessageTyping: 1 << 11,
  DirectMessages: 1 << 12,
  DirectMessageReactions: 1 << 13,
  DirectMessageTyping: 1 << 14,
  MessageContent: 1 << 15,
  GuildScheduledEvents: 1 << 16,
  AutoModerationConfiguration: 1 << 20,
  AutoModerationExecution: 1 << 21,
  GuildMessagePolls: 1 << 24,
  DirectMessagePolls: 1 << 25,
}
const INTENTS = Object.entries(INTENT)
export const KNOWN_INTENTS = INTENTS.reduce((all, [, bit]) => all | bit, 0)
export const intentNames = (intents: number) =>
  INTENTS.filter(([, bit]) => (intents & bit) !== 0).map(([name]) => name)

/**
 * Privileged intents Discord refuses, closing the whole Gateway session, unless the bot's
 * application flags allow them. Either flag of each pair does.
 */
export const PRIVILEGED: ReadonlyArray<readonly [string, number, number]> = [
  ['GuildPresences', INTENT.GuildPresences, (1 << 12) | (1 << 13)],
  ['GuildMembers', INTENT.GuildMembers, (1 << 14) | (1 << 15)],
  ['MessageContent', INTENT.MessageContent, (1 << 18) | (1 << 19)],
]

export interface GatewayDispatch {
  /** The discord.js events it fires. */
  readonly events: ReadonlyArray<string>
  /** The intent a workflow must declare to receive it in a guild, and in a direct message. */
  readonly guild: number
  readonly direct: number
}

/** A dispatch Discord sends for guilds only, under `intent`. */
const guildOnly = (intent: number, ...events: ReadonlyArray<string>): GatewayDispatch => ({
  events,
  guild: intent,
  direct: intent,
})
/** A dispatch for guilds and direct messages, each under its own intent. */
const anywhere = (
  guild: number,
  direct: number,
  ...events: ReadonlyArray<string>
): GatewayDispatch => ({ events, guild, direct })
/** A dispatch Discord sends whatever the intents. */
const always = (...events: ReadonlyArray<string>) => guildOnly(0, ...events)
const reactions = (event: string) =>
  anywhere(INTENT.GuildMessageReactions, INTENT.DirectMessageReactions, event)

/**
 * Every Gateway dispatch discord.js turns into client events a workflow can hear, by its `t`.
 * Docs list the events left out, and why (apps/docs/content/workflows.md).
 */
export const DISPATCHES: ReadonlyMap<string, GatewayDispatch> = new Map(
  Object.entries({
    GUILD_CREATE: guildOnly(INTENT.Guilds, 'guildCreate'),
    GUILD_UPDATE: guildOnly(INTENT.Guilds, 'guildUpdate'),
    GUILD_DELETE: guildOnly(INTENT.Guilds, 'guildDelete', 'guildUnavailable'),
    GUILD_ROLE_CREATE: guildOnly(INTENT.Guilds, 'roleCreate'),
    GUILD_ROLE_UPDATE: guildOnly(INTENT.Guilds, 'roleUpdate'),
    GUILD_ROLE_DELETE: guildOnly(INTENT.Guilds, 'roleDelete'),
    CHANNEL_CREATE: guildOnly(INTENT.Guilds, 'channelCreate'),
    CHANNEL_UPDATE: guildOnly(INTENT.Guilds, 'channelUpdate'),
    CHANNEL_DELETE: guildOnly(INTENT.Guilds, 'channelDelete'),
    CHANNEL_PINS_UPDATE: anywhere(INTENT.Guilds, INTENT.DirectMessages, 'channelPinsUpdate'),
    THREAD_CREATE: guildOnly(INTENT.Guilds, 'threadCreate'),
    THREAD_UPDATE: guildOnly(INTENT.Guilds, 'threadUpdate'),
    THREAD_DELETE: guildOnly(INTENT.Guilds, 'threadDelete'),
    THREAD_LIST_SYNC: guildOnly(INTENT.Guilds, 'threadListSync'),
    THREAD_MEMBER_UPDATE: guildOnly(INTENT.Guilds, 'threadMemberUpdate'),
    THREAD_MEMBERS_UPDATE: guildOnly(INTENT.Guilds, 'threadMembersUpdate'),
    STAGE_INSTANCE_CREATE: guildOnly(INTENT.Guilds, 'stageInstanceCreate'),
    STAGE_INSTANCE_UPDATE: guildOnly(INTENT.Guilds, 'stageInstanceUpdate'),
    STAGE_INSTANCE_DELETE: guildOnly(INTENT.Guilds, 'stageInstanceDelete'),
    GUILD_MEMBER_ADD: guildOnly(INTENT.GuildMembers, 'guildMemberAdd'),
    GUILD_MEMBER_UPDATE: guildOnly(INTENT.GuildMembers, 'guildMemberUpdate'),
    GUILD_MEMBER_REMOVE: guildOnly(INTENT.GuildMembers, 'guildMemberRemove'),
    GUILD_AUDIT_LOG_ENTRY_CREATE: guildOnly(INTENT.GuildModeration, 'guildAuditLogEntryCreate'),
    GUILD_BAN_ADD: guildOnly(INTENT.GuildModeration, 'guildBanAdd'),
    GUILD_BAN_REMOVE: guildOnly(INTENT.GuildModeration, 'guildBanRemove'),
    GUILD_SOUNDBOARD_SOUND_CREATE: guildOnly(INTENT.GuildExpressions, 'guildSoundboardSoundCreate'),
    GUILD_SOUNDBOARD_SOUND_UPDATE: guildOnly(INTENT.GuildExpressions, 'guildSoundboardSoundUpdate'),
    GUILD_SOUNDBOARD_SOUND_DELETE: guildOnly(INTENT.GuildExpressions, 'guildSoundboardSoundDelete'),
    GUILD_SOUNDBOARD_SOUNDS_UPDATE: guildOnly(
      INTENT.GuildExpressions,
      'guildSoundboardSoundsUpdate',
    ),
    GUILD_INTEGRATIONS_UPDATE: guildOnly(INTENT.GuildIntegrations, 'guildIntegrationsUpdate'),
    WEBHOOKS_UPDATE: guildOnly(INTENT.GuildWebhooks, 'webhooksUpdate'),
    INVITE_CREATE: guildOnly(INTENT.GuildInvites, 'inviteCreate'),
    INVITE_DELETE: guildOnly(INTENT.GuildInvites, 'inviteDelete'),
    VOICE_STATE_UPDATE: guildOnly(INTENT.GuildVoiceStates, 'voiceStateUpdate'),
    VOICE_CHANNEL_EFFECT_SEND: guildOnly(INTENT.GuildVoiceStates, 'voiceChannelEffectSend'),
    PRESENCE_UPDATE: guildOnly(INTENT.GuildPresences, 'presenceUpdate'),
    MESSAGE_CREATE: anywhere(INTENT.GuildMessages, INTENT.DirectMessages, 'messageCreate'),
    MESSAGE_UPDATE: anywhere(INTENT.GuildMessages, INTENT.DirectMessages, 'messageUpdate'),
    MESSAGE_DELETE: anywhere(INTENT.GuildMessages, INTENT.DirectMessages, 'messageDelete'),
    MESSAGE_DELETE_BULK: guildOnly(INTENT.GuildMessages, 'messageDeleteBulk'),
    MESSAGE_REACTION_ADD: reactions('messageReactionAdd'),
    MESSAGE_REACTION_REMOVE: reactions('messageReactionRemove'),
    MESSAGE_REACTION_REMOVE_ALL: reactions('messageReactionRemoveAll'),
    MESSAGE_REACTION_REMOVE_EMOJI: reactions('messageReactionRemoveEmoji'),
    TYPING_START: anywhere(INTENT.GuildMessageTyping, INTENT.DirectMessageTyping, 'typingStart'),
    MESSAGE_POLL_VOTE_ADD: anywhere(
      INTENT.GuildMessagePolls,
      INTENT.DirectMessagePolls,
      'messagePollVoteAdd',
    ),
    MESSAGE_POLL_VOTE_REMOVE: anywhere(
      INTENT.GuildMessagePolls,
      INTENT.DirectMessagePolls,
      'messagePollVoteRemove',
    ),
    GUILD_SCHEDULED_EVENT_CREATE: guildOnly(
      INTENT.GuildScheduledEvents,
      'guildScheduledEventCreate',
    ),
    GUILD_SCHEDULED_EVENT_UPDATE: guildOnly(
      INTENT.GuildScheduledEvents,
      'guildScheduledEventUpdate',
    ),
    GUILD_SCHEDULED_EVENT_DELETE: guildOnly(
      INTENT.GuildScheduledEvents,
      'guildScheduledEventDelete',
    ),
    GUILD_SCHEDULED_EVENT_USER_ADD: guildOnly(
      INTENT.GuildScheduledEvents,
      'guildScheduledEventUserAdd',
    ),
    GUILD_SCHEDULED_EVENT_USER_REMOVE: guildOnly(
      INTENT.GuildScheduledEvents,
      'guildScheduledEventUserRemove',
    ),
    AUTO_MODERATION_RULE_CREATE: guildOnly(
      INTENT.AutoModerationConfiguration,
      'autoModerationRuleCreate',
    ),
    AUTO_MODERATION_RULE_UPDATE: guildOnly(
      INTENT.AutoModerationConfiguration,
      'autoModerationRuleUpdate',
    ),
    AUTO_MODERATION_RULE_DELETE: guildOnly(
      INTENT.AutoModerationConfiguration,
      'autoModerationRuleDelete',
    ),
    AUTO_MODERATION_ACTION_EXECUTION: guildOnly(
      INTENT.AutoModerationExecution,
      'autoModerationActionExecution',
    ),
    INTERACTION_CREATE: always('interactionCreate'),
    APPLICATION_COMMAND_PERMISSIONS_UPDATE: always('applicationCommandPermissionsUpdate'),
    ENTITLEMENT_CREATE: always('entitlementCreate'),
    ENTITLEMENT_UPDATE: always('entitlementUpdate'),
    ENTITLEMENT_DELETE: always('entitlementDelete'),
    SUBSCRIPTION_CREATE: always('subscriptionCreate'),
    SUBSCRIPTION_UPDATE: always('subscriptionUpdate'),
    SUBSCRIPTION_DELETE: always('subscriptionDelete'),
    USER_UPDATE: always('userUpdate'),
  }),
)

/** The discord.js events a workflow may listen for. */
export const WORKFLOW_EVENTS: ReadonlySet<string> = new Set(
  [...DISPATCHES.values()].flatMap(({ events }) => events),
)
/** Bots listen for these by habit. A workflow never logs in or connects, so they never fire. */
export const SILENT_EVENTS: ReadonlySet<string> = new Set([
  'ready',
  'clientReady',
  'error',
  'warn',
  'debug',
])
/** The event a workflow's clients hear each tick of the cron schedules in their options. */
export const SCHEDULE_EVENT = 'schedule'
