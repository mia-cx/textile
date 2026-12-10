import { randomUUID } from 'node:crypto'
import type { OperationEntry } from '@mia-cx/discord-catalog'
import { McpRequestContext, type Principal, ValidationError } from '@textile/core'
import type { DiscordRest } from '@textile/discord-api/relay'
import type {
  DueSchedule,
  EnabledRevision,
  PendingSchedule,
  RecordedWorkflowRun,
  SecretSummary,
  Storage,
  WorkflowGrants,
  WorkflowRevision,
  WorkflowRunOutcome,
} from '@textile/storage'
import type { Bundler, WorkflowSource } from '@textile/workflow-bundle'
import { Effect, Redacted } from 'effect'
import {
  ACTIVITY_CLIENT_SECRET,
  type ActivityInput,
  activityFiles,
  activityTarget,
} from './activities.ts'
import { type KvStore, makeBroker, type Presence, type ScheduleStore, storedKv } from './broker.ts'
import {
  bundleWorkflow,
  localBundler,
  ScriptBuildError,
  type ScriptModule,
  withRuntime,
} from './bundle.ts'
import { checkScheduleFloor, MIN_SCHEDULE_INTERVAL_MINUTES, parseCron } from './cron.ts'
import {
  type DatabaseAnswer,
  type DatabaseQuery,
  DatabaseRefusal,
  type Dispatch,
} from './dispatch.ts'
import { fetchPublic } from './egress.ts'
import type { ForwardedInteraction } from './grants.ts'
import {
  type GatewayEvent,
  type GatewaySlice,
  type IsolateHost,
  makeRunQueue,
  type RouteRequest,
  type WorkflowTrigger,
} from './isolate-host.ts'
import {
  answer,
  ROUTE_BODY_LIMIT_BYTES,
  ROUTE_PREFIX,
  ROUTE_REQUESTS_PER_BOT,
  ROUTE_TIMEOUT_MS,
  refuseRoute as refuse,
  routePath,
  WORKFLOW_NAME,
} from './routes.ts'
import {
  causeOf,
  clippedError,
  EVENT_TIMEOUT_MS,
  failure,
  INTERACTION_ADMISSION_MS,
  RUNS_KEPT,
  redactor,
  storable,
  storedLogs,
} from './runs.ts'
import {
  MAX_PENDING_SCHEDULES,
  makeScheduler,
  SCHEDULE_PAYLOAD_LIMIT_BYTES,
  type SchedulerClock,
  scheduledCall,
  storedSchedules,
} from './schedules.ts'
import { SECRET_NAME, SECRET_VALUE_LIMIT_BYTES, type SecretVault, withSecrets } from './secrets.ts'

export { KV_KEY_LIMIT_BYTES, KV_LIMIT_BYTES } from './broker.ts'
export {
  EVENT_TIMEOUT_MS,
  INTERACTION_ADMISSION_MS,
  MAX_PENDING_SCHEDULES,
  ROUTE_BODY_LIMIT_BYTES,
  ROUTE_PREFIX,
  ROUTE_TIMEOUT_MS,
  RUNS_KEPT,
  routePath,
  SCHEDULE_PAYLOAD_LIMIT_BYTES,
  WORKFLOW_NAME,
}

/** Discord's Gateway intent bits, by discord.js's names. */
const INTENT = {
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
const KNOWN_INTENTS = INTENTS.reduce((all, [, bit]) => all | bit, 0)
export const intentNames = (intents: number) =>
  INTENTS.filter(([, bit]) => (intents & bit) !== 0).map(([name]) => name)

/**
 * Privileged intents Discord refuses, closing the whole Gateway session, unless the bot's
 * application flags allow them. Either flag of each pair does.
 */
const PRIVILEGED: ReadonlyArray<readonly [string, number, number]> = [
  ['GuildPresences', INTENT.GuildPresences, (1 << 12) | (1 << 13)],
  ['GuildMembers', INTENT.GuildMembers, (1 << 14) | (1 << 15)],
  ['MessageContent', INTENT.MessageContent, (1 << 18) | (1 << 19)],
]

interface GatewayDispatch {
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
const DISPATCHES: ReadonlyMap<string, GatewayDispatch> = new Map(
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
const SILENT_EVENTS = new Set(['ready', 'clientReady', 'error', 'warn', 'debug'])
/** The event a workflow's clients hear each tick of the cron schedules in their options. */
export const SCHEDULE_EVENT = 'schedule'

/** Dispatches about a guild itself, which name it by `id` rather than `guild_id`. */
const GUILD_ITSELF = new Set(['GUILD_CREATE', 'GUILD_UPDATE', 'GUILD_DELETE'])
const guildOf = ({ t, d }: GatewayEvent) => (GUILD_ITSELF.has(t) ? d.id : d.guild_id) ?? undefined

/** Component and modal submit interactions, which act on state each other's clicks change. */
const ORDERED_INTERACTIONS = new Set([3, 5])

/**
 * The line a click or modal submit keeps its order in, from the shard to the workflow: its
 * guild's, or outside guilds its user's. Undefined for every other dispatch, commands and
 * autocomplete included.
 */
export const interactionLine = ({ t, d }: GatewayEvent) => {
  if (t !== 'INTERACTION_CREATE' || !ORDERED_INTERACTIONS.has(d.type as number)) return undefined
  if (d.guild_id != null) return `interactions:${String(d.guild_id)}`
  // Outside guilds, Discord names the user who acted in `user`.
  return `interactions:user:${String((d.user as { id?: unknown } | undefined)?.id)}`
}

/**
 * The queue a workflow runs a dispatch in. A guild's events, and a direct message channel's, run
 * in order. Clicks and modal submits run in order apart from them, so they never wait on ordinary
 * events. Commands and autocomplete run at once.
 */
const queueOf = (dispatch: GatewayEvent) => {
  const { t, d } = dispatch
  if (t === 'INTERACTION_CREATE') {
    return interactionLine(dispatch) ?? `interaction:${String(d.id)}`
  }
  return String(
    guildOf(dispatch) ?? (d.channel_id == null ? 'application' : `direct:${String(d.channel_id)}`),
  )
}

/**
 * Who acted, for the dispatches where a workflow answering the bot's own action could loop: its
 * messages, typing, presence, audit log entries, and messages AutoMod blocked.
 */
const ACTOR_OF = new Map<string, (d: Record<string, unknown>) => unknown>([
  ['MESSAGE_CREATE', (d) => (d.author as { id?: unknown } | undefined)?.id],
  ['TYPING_START', (d) => d.user_id],
  ['PRESENCE_UPDATE', (d) => (d.user as { id?: unknown } | undefined)?.id],
  ['GUILD_AUDIT_LOG_ENTRY_CREATE', (d) => d.user_id],
  ['AUTO_MODERATION_ACTION_EXECUTION', (d) => d.user_id],
])

const SOURCE_LIMIT_BYTES = 256 * 1024
const PROBE_TIMEOUT_MS = 10_000
/**
 * Runs one bot host may have posted to the dispatch Worker and not yet heard back from. Each is
 * an HTTP request, not a process, so far more than `isolates` runs.
 */
const DISPATCHED_AT_ONCE = 256
/** A run on the dispatch Worker loads nothing here: its user Worker carries its modules. */
const NO_MODULES: ReadonlyArray<ScriptModule> = []
/** What a publish probe may call: nothing, wherever it loads. */
const NO_GRANTS = { operations: [], families: [], hosts: [] }
/** A wait nobody cancels: a publish waits for its probe, which has a deadline of its own. */
const NEVER = new AbortController().signal
/** How long a route request may wait for a process slot before it is turned away. */
const ROUTE_ADMISSION_MS = 2_000

const HOUR_MS = 60 * 60 * 1000
/** How long a run's record stays readable. */
export const RUN_RETENTION_MS = 7 * 24 * HOUR_MS
/** How often expired run records are deleted, at most. */
const PRUNE_INTERVAL_MS = HOUR_MS

/** A Gateway event for an online bot, with the token a run acts with. */
export interface WorkflowEvent {
  readonly botId: string
  readonly token: string
  readonly dispatch: GatewayEvent
  /** What the bot's Gateway cache held for it before it applied, when it held anything. */
  readonly slice?: GatewaySlice
  /**
   * When a shard received it, in epoch milliseconds, so an interaction's wait to start counts
   * from there, not from its arrival on the bot's REST owner. Now by default.
   */
  readonly receivedAt?: number
}

/**
 * The bot host's side of workflows: who stays online, with which intents, its presence, and the
 * token an online bot's scheduled runs act with.
 */
export interface WorkflowBots {
  readonly hold: (botId: string, intents: number | undefined) => Promise<void>
  /** Rejects when the bot is offline. */
  readonly updatePresence: (botId: string, presence: Presence) => Promise<void>
  /** The token of a bot this host serves, which route requests and schedules act with. */
  readonly tokenOf: (botId: string) => string | undefined
  /** Whether enabled workflows hold this bot here, even while Discord has it offline. */
  readonly holds: (botId: string) => boolean
}

export interface WorkflowHostOptions {
  readonly storage: Storage
  readonly isolates: IsolateHost
  readonly bots: WorkflowBots
  /** The wall clock schedules fire and run records are dated by. */
  readonly clock: SchedulerClock
  readonly operations: ReadonlyArray<OperationEntry>
  /**
   * Builds each published revision: the bundling Worker's `remoteBundler`, or by default this
   * process, installing from npm's public registry.
   */
  readonly bundler?: Bundler
  /**
   * Borrow the REST client a bot's workflows call Discord through, acting with `token`. The bot
   * host lends the bot's own rate limiter, so workflows and agent calls share its limits.
   */
  readonly rest: (botId: string, token: Redacted.Redacted<string>) => BorrowedRest
  /** Bots' workflow secrets, which runs read their declared ones from. */
  readonly secrets: SecretVault
  /**
   * Runs Gateway events as user Workers on the dispatch Worker, which records them, in place of
   * `isolates`. This host still decides which workflows hear each event and keeps their order, and
   * fires no schedules: the dispatch Worker's cron trigger does. Routes and publishing are
   * unchanged.
   */
  readonly dispatch?: Dispatch
  /**
   * The dispatch Worker's hostname for Discord Activities, such as `activities.example.com`. With
   * `dispatch`, workflows can carry an Activity; without either, publishing one is refused.
   */
  readonly activityHost?: string
  /** Operator-facing failures. Never receives a token or a secret. */
  readonly log: (message: string) => void
}

/** A bot's REST client, lent until `release`. */
export interface BorrowedRest {
  readonly client: DiscordRest['Service']
  readonly release: () => void
}

/** Who is changing a bot's workflows. */
export interface WorkflowCaller {
  readonly botId: string
  readonly botUser: unknown
  /** The Discord user ID of the human whose relay login made the call. */
  readonly actorId: string
}

export interface WorkflowListing {
  readonly workflows: ReadonlyArray<{
    readonly name: string
    readonly latestRevision: number
    readonly enabled: {
      readonly revision: number
      readonly events: ReadonlyArray<string>
      readonly intents: ReadonlyArray<string>
      /** The path of its inbound HTTP route, or null when it has no fetch handler. */
      readonly route: string | null
      readonly schedules: ReadonlyArray<string>
      readonly grants: WorkflowGrants
      readonly packages: ReadonlyArray<string>
      readonly secrets: ReadonlyArray<string>
      readonly database: boolean
      /** Its Discord Activity's URL mapping target, or null when it carries none. */
      readonly activity: string | null
    } | null
  }>
  /**
   * What the bot's workflows scheduled with `schedule()`: how many are pending, and the soonest,
   * each with its payload's size but never the payload, which can carry a secret.
   */
  readonly scheduled: {
    readonly pending: number
    readonly soonest: ReadonlyArray<PendingSchedule>
  }
  readonly changes: Awaited<ReturnType<Storage['workflowChanges']>>
}

export interface WorkflowHost {
  /**
   * Load the source in an isolate to find its events, intents, and schedules, then store a new
   * revision.
   */
  readonly publish: (
    caller: WorkflowCaller,
    input: {
      readonly name: string
      readonly source: string
      readonly grants: WorkflowGrants
      /** npm packages the source imports, by version, range, or tag. */
      readonly dependencies?: Readonly<Record<string, string>>
      /** A package-lock.json pinning every version `dependencies` installs. */
      readonly lockfile?: string
      /** The names of the bot's secrets its runs may read. */
      readonly secrets?: ReadonlyArray<string>
      /** Whether its runs use the bot's D1 database as `db`. */
      readonly database?: boolean
      /** A Discord Activity's static files, by path. */
      readonly activity?: ActivityInput
    },
  ) => Promise<WorkflowRevision>
  /**
   * Bot `botId`'s Activity of workflow `name`, as the Developer Portal's URL mapping takes it, or
   * null on a relay that serves no Activities.
   */
  readonly activityTarget: (botId: string, name: string) => string | null
  readonly list: (botId: string) => Promise<WorkflowListing>
  /** Seal and store a bot's secret under `name`, replacing any value it had. */
  readonly setSecret: (caller: WorkflowCaller, name: string, value: string) => Promise<void>
  readonly deleteSecret: (caller: WorkflowCaller, name: string) => Promise<void>
  /** A bot's secrets by name and when each was set, never their values. */
  readonly listSecrets: (botId: string) => Promise<ReadonlyArray<SecretSummary>>
  /**
   * Run SQL against the bot's D1 database on the dispatch Worker: a read at once, a write only
   * with the token its preview returned.
   */
  readonly queryDatabase: (
    caller: WorkflowCaller,
    query: Omit<DatabaseQuery, 'botId'>,
  ) => Promise<DatabaseAnswer>
  /**
   * Run a revision, the latest by default, on the bot's events. `applicationFlags` are the bot
   * application's, which decide whether Discord allows its privileged intents.
   */
  readonly enable: (
    caller: WorkflowCaller,
    name: string,
    revision: number | undefined,
    applicationFlags: number,
  ) => Promise<WorkflowRevision>
  readonly disable: (caller: WorkflowCaller, name: string) => Promise<void>
  readonly delete: (caller: WorkflowCaller, name: string) => Promise<void>
  /** The bot's most recent unexpired workflow runs, newest first. */
  readonly runs: (
    botId: string,
    query: { readonly name?: string; readonly failed?: boolean; readonly limit: number },
  ) => Promise<ReadonlyArray<RecordedWorkflowRun>>
  /**
   * Run every enabled workflow that listens for this event. Events of one guild run in order, and
   * so do its clicks and modal submits, apart from them.
   */
  readonly dispatch: (event: WorkflowEvent) => void
  /**
   * Answer a request to an enabled workflow's route with its fetch handler, abandoning it once
   * `signal` aborts. Every failure is a bare status: 404 for a bot this host doesn't hold or a
   * workflow that isn't enabled or has no route, 503 while busy, while an enabled route's bot is
   * offline, or when its revision stops mid-request, 504 past a deadline, and 502 when the
   * handler fails. Details go to the operator log only.
   */
  readonly serve: (
    botId: string,
    name: string,
    request: RouteRequest,
    signal: AbortSignal,
  ) => Promise<Response>
  /**
   * Keep every bot with enabled workflows that `owns` accepts online, fire their schedules, and
   * delete expired run records. Called once at startup.
   */
  readonly restore: (owns?: (botId: string) => boolean) => Promise<void>
  /** Stop firing schedules. */
  readonly close: () => Promise<void>
}

const invalid = (message: string, ...issues: ReadonlyArray<string>) =>
  new ValidationError({ message, issues })

/** Workflows call Discord from their listeners only, never while loading. */
const refuseAll = async () =>
  Response.json(
    { code: 0, message: 'A workflow calls Discord only from its listeners.' },
    { status: 403 },
  )

interface Enabled {
  readonly revision: EnabledRevision
  /** Replaced when compiling fails, so the next event compiles it again. */
  modules: Promise<ReadonlyArray<ScriptModule>>
  /** Aborted once the revision stops running: its queued runs never start, running ones end. */
  readonly stop: AbortController
}

/**
 * Load a revision's modules for later events; a failure is reported by the event that awaits it.
 * Each revision's bundle is read on its own, so no single storage read holds every bundle a bot
 * runs. Revisions stored before bundles were are bundled from their source here.
 */
const compile = (storage: Storage, { workflowId, botId, name, revision }: EnabledRevision) => {
  const modules = storage
    .loadWorkflowRevision(botId, name, revision)
    .then((stored) => {
      // A workflow deleted and published again under the same name reuses revision numbers, but
      // not its ID: its code must never run under the grants listed for the one before.
      if (stored?.workflowId !== workflowId) throw new Error('the revision no longer exists')
      return stored.bundle ?? bundleWorkflow(stored.source)
    })
    .then(withRuntime)
  modules.catch(() => {})
  return modules
}

/**
 * Check a workflow for what can't run in an isolate, then bundle it with its dependencies. Every
 * failure the agent can fix becomes a validation error.
 */
const buildRevision = async (bundler: Bundler, workflow: WorkflowSource) => {
  try {
    return await bundler(workflow)
  } catch (error) {
    if (error instanceof ScriptBuildError) throw invalid(error.message, ...error.issues)
    throw error
  }
}

/** Identifies a revision across a delete and a republish under the same name. */
const revisionKey = ({ name, revision, publishedAt }: EnabledRevision) =>
  `${name}:${revision}:${publishedAt.getTime()}`

/** Names a revision in operator logs. */
const labelOf = ({ botId, name, revision }: EnabledRevision) =>
  `Workflow ${name} (revision ${revision}) of bot ${botId}`

/** `promise`, or a rejection with `signal`'s reason once it aborts first. */
const until = <A>(promise: Promise<A>, signal: AbortSignal) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  ])

/** Who a workflow's Discord calls run as, for the REST client's request context. */
const WORKFLOW_PRINCIPAL: Principal = { id: 'workflow', kind: 'discord-bot', scopes: new Set() }

type Payload = Record<string, unknown>
/** A payload's list of objects, empty when Discord left it out. */
const listOf = (field: unknown) => (field ?? []) as ReadonlyArray<Payload>

/**
 * What a revision may see of an event, as Discord applies its intents: nothing outside them; in a
 * guild, no message content without MessageContent; a new guild's voice states only with
 * GuildVoiceStates, and its presences and other members only with GuildPresences; other users
 * joining or leaving a thread only with GuildMembers, and their presences only with
 * GuildPresences.
 */
const visibleTo = (revision: EnabledRevision, kind: GatewayDispatch, event: WorkflowEvent) => {
  const { t, d } = event.dispatch
  const { botId } = event
  const inGuild = guildOf(event.dispatch) !== undefined
  const needed = inGuild ? kind.guild : kind.direct
  if ((revision.intents & needed) !== needed) return undefined
  const has = (intent: number) => (revision.intents & intent) !== 0
  switch (t) {
    case 'MESSAGE_CREATE':
    case 'MESSAGE_UPDATE':
      return !inGuild || has(INTENT.MessageContent)
        ? event.dispatch
        : { t, d: visibleMessage(d, botId) }
    case 'AUTO_MODERATION_ACTION_EXECUTION':
      return has(INTENT.MessageContent)
        ? event.dispatch
        : { t, d: { ...d, content: '', matched_content: '' } }
    case 'GUILD_CREATE': {
      // Without GuildPresences, Discord lists only the bot and the members in voice channels.
      const shown = new Set([botId, ...listOf(d.voice_states).map((state) => state.user_id)])
      const members = listOf(d.members).filter((member) =>
        shown.has((member.user as Payload | undefined)?.id),
      )
      return {
        t,
        d: {
          ...d,
          ...(has(INTENT.GuildVoiceStates) ? {} : { voice_states: [] }),
          ...(has(INTENT.GuildPresences) ? {} : { presences: [], members }),
        },
      }
    }
    case 'THREAD_MEMBERS_UPDATE': {
      // Without GuildMembers, Discord sends only the bot's own joins and leaves.
      const shown = (id: unknown) => has(INTENT.GuildMembers) || id === botId
      const added = listOf(d.added_members)
        .filter((member) => shown(member.user_id))
        .map((member) => (has(INTENT.GuildPresences) ? member : { ...member, presence: null }))
      const removed = ((d.removed_member_ids ?? []) as ReadonlyArray<unknown>).filter(shown)
      if (added.length === 0 && removed.length === 0) return undefined
      return { t, d: { ...d, added_members: added, removed_member_ids: removed } }
    }
    default:
      return event.dispatch
  }
}

/** The parts of a slice the bot host's guild cache fills, which discord.js caches under Guilds. */
const GUILD_STATE: ReadonlyArray<keyof GatewaySlice> = ['guild', 'channel', 'parent', 'me']

/**
 * What a revision may see of an event's cache slice: what discord.js would have cached with its
 * intents. Guilds, their roles and channels, and the bot's own member need Guilds; another cached
 * member needs GuildMembers. The old message comes with the event itself, so its intent already
 * holds; in a guild, its content follows `visibleMessage` without MessageContent. The cache keeps
 * no presences. The packet's own fields are untouched.
 */
const visibleSlice = (
  revision: EnabledRevision,
  { botId, dispatch, slice }: WorkflowEvent,
): GatewaySlice | undefined => {
  if (slice === undefined) return undefined
  const has = (intent: number) => (revision.intents & intent) !== 0
  const hidesContent = guildOf(dispatch) !== undefined && !has(INTENT.MessageContent)
  const keys = [
    ...(has(INTENT.Guilds) ? GUILD_STATE : []),
    ...(has(INTENT.GuildMembers) ? (['member'] as const) : []),
  ]
  const visible: GatewaySlice = {
    ...Object.fromEntries(keys.flatMap((key) => (slice[key] ? [[key, slice[key]]] : []))),
    ...(slice.message && {
      message: hidesContent ? visibleMessage(slice.message, botId) : slice.message,
    }),
  }
  return Object.keys(visible).length === 0 ? undefined : visible
}

type Message = Record<string, unknown>

/**
 * A message as an app without MessageContent sees it. Each message, including the ones it quotes
 * or forwards, keeps its content only if the app wrote it or it mentions the app.
 */
const visibleMessage = (
  { referenced_message, message_snapshots, ...message }: Message,
  botId: string,
): Message => {
  const { poll: _, ...rest } = message
  const author = message.author as { id?: unknown } | undefined
  const mentioned = ((message.mentions ?? []) as ReadonlyArray<{ id?: unknown }>).some(
    (user) => user.id === botId,
  )
  return {
    ...(author?.id === botId || mentioned
      ? message
      : { ...rest, content: '', embeds: [], attachments: [], components: [] }),
    ...(referenced_message == null
      ? { referenced_message }
      : { referenced_message: visibleMessage(referenced_message as Message, botId) }),
    ...(Array.isArray(message_snapshots)
      ? {
          message_snapshots: message_snapshots.map((snapshot: { message?: Message }) => ({
            ...snapshot,
            ...(snapshot.message === undefined
              ? {}
              : { message: visibleMessage(snapshot.message, botId) }),
          })),
        }
      : {}),
  }
}

const SCHEDULES_HINT =
  "source: list five-field cron expressions, in UTC, in the Client's schedules option, as in new Client({ intents: [], schedules: ['0 9 * * *'] })."

const SECRET_NAME_HINT =
  'Name a secret with 1 to 64 uppercase letters, digits, and underscores, not starting with a digit, as in WEBHOOK_SECRET.'

/** Each schedule is searched for its next firing every minute, so a workflow declares few. */
export const MAX_SCHEDULES = 10

/** How many of a bot's pending schedules its workflow listing shows, soonest first. */
export const SCHEDULES_LISTED = 20

/** Each line a run logs is searched for each secret it read, so a workflow declares few. */
export const MAX_SECRETS = 20

/**
 * The cron schedules a revision's clients declare, if there are few, each parses, and together
 * they fire at most every few minutes. The probe has checked that each client hears its own.
 */
const checkSchedules = (declared: ReadonlyArray<unknown>): ReadonlyArray<string> => {
  if (declared.length > MAX_SCHEDULES) {
    throw invalid(`The workflow declares more than ${MAX_SCHEDULES} schedules.`, SCHEDULES_HINT)
  }
  const parsed = declared.map((cron) => {
    if (typeof cron !== 'string') {
      throw invalid(`Schedule ${String(cron)} is not a string.`, SCHEDULES_HINT)
    }
    const schedule = parseCron(cron)
    if ('reason' in schedule) {
      throw invalid(`Schedule "${cron}" is not valid: ${schedule.reason}`, SCHEDULES_HINT)
    }
    return { cron, schedule }
  })
  if (checkScheduleFloor(...parsed.map(({ schedule }) => schedule)) !== undefined) {
    throw invalid(
      `The workflow's schedules fire more often than every ${MIN_SCHEDULE_INTERVAL_MINUTES} minutes.`,
      `${SCHEDULES_HINT} Schedules that fire at the same minute count as 0 minutes apart.`,
    )
  }
  return parsed.map(({ cron }) => cron)
}

export const makeWorkflowHost = ({
  storage,
  isolates,
  bots,
  clock,
  operations,
  bundler = localBundler(),
  rest,
  secrets,
  dispatch,
  activityHost,
  log,
}: WorkflowHostOptions): WorkflowHost => {
  const now = clock.date
  /** Activities exist only where the dispatch Worker serves them, on its Activity host. */
  const activities = dispatch === undefined ? undefined : activityHost
  const activityTargetOf = (botId: string, name: string) =>
    activities === undefined ? null : activityTarget(activities, botId, name)
  /** The order and admission of runs posted to the dispatch Worker, as `isolates` keeps its own. */
  const dispatched = dispatch === undefined ? undefined : makeRunQueue(DISPATCHED_AT_ONCE)
  /** Each bot's enabled revisions, compiled once and dropped whenever they change. */
  const enabled = new Map<string, Promise<ReadonlyArray<Enabled>>>()
  /** Routing for one bot runs in event order, so its workflows' lines fill in event order. */
  const routing = new Map<string, Promise<void>>()
  /** Each workflow's runs waiting to be queued, in order, by the queue they run in. */
  const enqueuing = new WeakMap<Enabled, Map<string, Promise<void>>>()
  /** Refreshes for one bot run in order, so the last change decides what the bot host holds. */
  const refreshing = new Map<string, Promise<void>>()
  /**
   * Each bot's own user, which its isolates report as `client.user`, by the token it was read
   * with. A resumed session brings no READY to read it from.
   */
  const users = new Map<string, { readonly token: string; readonly user: Promise<unknown> }>()

  /**
   * Read the bot's enabled revisions. A revision still enabled keeps its entry from `previous`,
   * so the stop signal its queued runs carry is the one a later change aborts.
   */
  const load = (botId: string, previous: ReadonlyArray<Enabled> = []) => {
    const kept = new Map(previous.map((entry) => [revisionKey(entry.revision), entry]))
    const list = storage.enabledRevisions(botId).then((revisions) =>
      revisions.map(
        (revision) =>
          kept.get(revisionKey(revision)) ?? {
            revision,
            modules: compile(storage, revision),
            stop: new AbortController(),
          },
      ),
    )
    enabled.set(botId, list)
    // A failed read is retried on the next event.
    list.catch(() => {
      if (enabled.get(botId) === list) enabled.delete(botId)
    })
    return list
  }

  const enabledFor = (botId: string) => enabled.get(botId) ?? load(botId)

  /**
   * Point the bot host and the dispatcher at the bot's enabled revisions after a change, and stop
   * every run of a revision that no longer runs.
   */
  const refresh = (botId: string) => {
    const done = (refreshing.get(botId) ?? Promise.resolve()).then(async () => {
      const previous = (await enabled.get(botId)?.catch(() => undefined)) ?? []
      const revisions = await load(botId, previous).catch((error: unknown) => {
        // The change is stored, but which revisions still run is unknown: stop them all, and let
        // the next event start the ones that are enabled afresh.
        for (const entry of previous) entry.stop.abort()
        throw error
      })
      for (const entry of previous) if (!revisions.includes(entry)) entry.stop.abort()
      await bots.hold(
        botId,
        revisions.length === 0
          ? undefined
          : revisions.reduce((all, { revision }) => all | revision.intents, 0),
      )
    })
    refreshing.set(
      botId,
      done.catch(() => {}),
    )
    return done
  }

  const userFor = (botId: string, token: string) => {
    const current = users.get(botId)
    if (current?.token === token) return current.user
    const { client, release } = rest(botId, Redacted.make(token))
    const user = Effect.runPromise(
      client.request({ method: 'GET', route: '/users/@me', operationFamily: 'user' }),
    ).finally(release)
    const entry = { token, user }
    users.set(botId, entry)
    // A failed lookup is retried on the next event.
    user.catch(() => {
      if (users.get(botId) === entry) users.delete(botId)
    })
    return user
  }

  /**
   * Keep the profile a USER_UPDATE brings, so later runs sign in as the bot is now. Resolves to
   * the profile observed before it, or the bot's ID alone when none was.
   */
  const updateUser = async (botId: string, token: string, user: unknown) => {
    const known = users.get(botId)
    users.set(botId, { token, user: Promise.resolve(user) })
    const before = known?.token === token ? await known.user.catch(() => undefined) : undefined
    return before ?? { id: botId }
  }

  /**
   * A revision's compiled modules, or undefined once it has logged why they did not compile.
   * Everything waiting on one failed compile shares one retry.
   */
  const modulesOf = (workflow: Enabled) => {
    const { modules } = workflow
    return modules.catch((error: unknown) => {
      if (workflow.modules === modules) {
        log(`${labelOf(workflow.revision)} did not compile: ${String(error)}`)
        workflow.modules = compile(storage, workflow.revision)
      }
      return undefined
    })
  }

  /** Route requests each bot has waiting or running. */
  const serving = new Map<string, number>()

  /** `operation`, its failure told to the operator as what `failed`, redacted. */
  const reporting =
    (failed: string, redact: (text: string) => string) =>
    <A>(operation: Promise<A>) =>
      operation.catch((error: unknown) => {
        log(`${failed}: ${redact(String(error))}`)
        throw error
      })

  /** A workflow's own KV store, whichever revision runs. Its failures reach the operator. */
  const kvFor = (workflowId: string, label: string, redact: (text: string) => string): KvStore => {
    const reported = reporting(`${label}: KV failed`, redact)
    const store = storedKv(storage, workflowId)
    return {
      get: (key) => reported(store.get(key)),
      set: (key, value) => reported(store.set(key, value)),
      delete: (key) => reported(store.delete(key)),
    }
  }

  /** A workflow's scheduled work, whichever revision runs. Its failures reach the operator. */
  const schedulesFor = (
    workflowId: string,
    label: string,
    redact: (text: string) => string,
  ): ScheduleStore => {
    const reported = reporting(`${label}: scheduling failed`, redact)
    const store = storedSchedules(storage, workflowId, now)
    return {
      add: (when, handler, payload) => reported(store.add(when, handler, payload)),
      cancel: (id) => reported(store.cancel(id)),
    }
  }

  let prunedAt = Number.NEGATIVE_INFINITY
  /** Delete expired run records, at most once an interval. Every bot host does, harmlessly. */
  const prune = () => {
    const at = now()
    if (at - prunedAt < PRUNE_INTERVAL_MS) return
    prunedAt = at
    storage
      .pruneWorkflowRuns(new Date(at - RUN_RETENTION_MS))
      .catch((error: unknown) => log(`Pruning workflow runs failed: ${String(error)}`))
  }

  /**
   * The broker for one run: the revision's grants over the bot's REST client, presence, the
   * workflow's KV store, and its declared secrets. `trigger` names what started the run, in its
   * Discord calls' request context. `hidden` holds the run's tokens, and gains each secret it
   * unseals; KV failures are redacted of them.
   */
  const brokerFor = (
    revision: EnabledRevision,
    client: DiscordRest['Service'],
    trigger: string,
    hidden: string[],
    interaction?: ForwardedInteraction,
  ) => {
    const label = labelOf(revision)
    const redact = redactor(hidden)
    const broker = makeBroker({
      operations,
      grants: revision.grants,
      discord: (call, signal) =>
        client.request(call).pipe(
          // DiscordRest aborts its HTTP request with the request context's signal.
          Effect.provideService(McpRequestContext, {
            requestId: `${label}: ${trigger}`,
            signal,
            progressToken: undefined,
            notify: undefined,
            principal: WORKFLOW_PRINCIPAL,
          }),
        ),
      ...(interaction === undefined ? {} : { interaction }),
      updatePresence: async (presence) => bots.updatePresence(revision.botId, presence),
      kv: kvFor(revision.workflowId, label, redact),
      schedules: schedulesFor(revision.workflowId, label, redact),
      egress: fetchPublic,
      // The URL can hold an interaction token, so only the reason is logged.
      onDenied: ({ method, reason }) => log(`${label}: refused ${method}: ${reason}`),
    })
    return withSecrets(
      broker,
      revision.secrets,
      () => secrets.load(revision.botId, revision.secrets),
      hidden,
      (error) => log(`${label}: its secrets did not load: ${redact(String(error))}`),
    )
  }

  /**
   * Records one run of `revision` on `event`, received at `receivedAt`. `error` arrives redacted
   * and clipped; logs are redacted and cut here.
   */
  const recorder =
    (
      revision: EnabledRevision,
      event: string,
      receivedAt: Date,
      redact: (text: string) => string,
    ) =>
    (outcome: WorkflowRunOutcome, error: string | null, logs: ReadonlyArray<string>) =>
      storage
        .recordWorkflowRun(
          {
            workflowId: revision.workflowId,
            revision: revision.revision,
            event,
            outcome,
            error: error === null ? null : storable(error),
            logs: storedLogs(logs.map((line) => storable(redact(line)))),
            receivedAt,
            finishedAt: new Date(now()),
          },
          RUNS_KEPT,
        )
        .then(prune, (error: unknown) =>
          log(`${labelOf(revision)}: its run was not recorded: ${String(error)}`),
        )

  /**
   * Queue one workflow's run of one Gateway event, schedule tick, or scheduled call, received at
   * `receivedAt`. Enqueues before returning, so callers keep order.
   */
  const run = (
    botId: string,
    token: string,
    trigger: WorkflowTrigger,
    workflow: Enabled,
    botUser: unknown,
    modules: ReadonlyArray<ScriptModule>,
    receivedAt = now(),
  ) => {
    const packet = 'event' in trigger ? trigger.event : undefined
    const d = packet?.d ?? {}
    const { name } = workflow.revision
    const label = labelOf(workflow.revision)
    /** What it ran for, as its logs and run record name it. */
    const cause = causeOf(trigger)
    const isInteraction = packet?.t === 'INTERACTION_CREATE'
    const hidden = [
      token,
      ...(isInteraction && typeof d.token === 'string' && d.token !== '' ? [d.token] : []),
    ]
    const redact = redactor(hidden)
    const record = recorder(workflow.revision, cause, new Date(receivedAt), redact)
    const queued = {
      // A workflow never waits on another workflow. Ticks queue apart from events.
      botId,
      queue: `${botId}:${name}:${packet === undefined ? SCHEDULE_EVENT : queueOf(packet)}`,
      signal: workflow.stop.signal,
      urgent: isInteraction,
      // Discord drops an interaction not answered within three seconds of the event, so the
      // wait to start counts from its receipt.
      ...(isInteraction
        ? { admitWithinMs: Math.max(0, INTERACTION_ADMISSION_MS - (now() - receivedAt)) }
        : {}),
    }
    if (dispatch !== undefined && dispatched !== undefined) {
      // The dispatch Worker records every run it receives, so this host records only one it never
      // sent, and only says why one it sent may not have run.
      let sent = false
      return dispatched
        .run(queued, () => {
          sent = true
          return dispatch.run(
            {
              botId,
              workflowId: workflow.revision.workflowId,
              revision: workflow.revision.revision,
              user: botUser,
              input: trigger,
              receivedAt,
            },
            workflow.stop.signal,
          )
        })
        .catch((error: unknown) => {
          // Disabled or deleted while queued or running.
          if (workflow.stop.signal.aborted) return
          const reason = clippedError(redact(String(error)))
          log(`${label} did not run${sent ? ' on the dispatch Worker' : ''}: ${reason}`)
          if (!sent) return record('skipped', reason, [])
        })
    }
    const { client, release } = rest(botId, Redacted.make(token))
    return isolates
      .run({
        ...queued,
        botUser,
        modules,
        timeoutMs: EVENT_TIMEOUT_MS,
        input: trigger,
        broker: brokerFor(
          workflow.revision,
          client,
          cause,
          hidden,
          isInteraction
            ? { id: String(d.id), applicationId: String(d.application_id), token: String(d.token) }
            : undefined,
        ),
      })
      .then(
        (outcome) => {
          if (outcome.outcome === 'completed') return record('completed', null, outcome.logs)
          const reason = clippedError(redact(failure(outcome)))
          log(`${label} failed on ${cause}: ${reason}`)
          return record(outcome.outcome, reason, 'logs' in outcome ? outcome.logs : [])
        },
        (error: unknown) => {
          // Disabled or deleted while queued or running.
          if (workflow.stop.signal.aborted) return
          const reason = clippedError(redact(String(error)))
          log(`${label} did not run: ${reason}`)
          return record('skipped', reason, [])
        },
      )
      .finally(release)
  }

  /** The bot's enabled revision of workflow `name` that has a route. */
  const enabledRoute = async (botId: string, name: string, signal: AbortSignal) =>
    (await until(enabledFor(botId), signal)).find(
      ({ revision }) => revision.name === name && revision.route,
    )

  /**
   * The answer for a bot with no running session. Any snowflake can be named, so only a bot its
   * workflows hold here reaches storage, and it is retried only while this route is enabled.
   */
  const offline = async (botId: string, name: string, signal: AbortSignal) => {
    if (!bots.holds(botId)) return refuse(404, 'not_found')
    try {
      return (await enabledRoute(botId, name, signal)) === undefined
        ? refuse(404, 'not_found')
        : refuse(503, 'unavailable', { 'retry-after': '1' })
    } catch {
      return signal.aborted
        ? refuse(504, 'workflow_timed_out')
        : refuse(503, 'unavailable', { 'retry-after': '1' })
    }
  }

  /**
   * Run `workflow`'s fetch handler for one request, record the run, and answer with its response
   * or a bare failure status. Rejects when the run never reached an outcome: stopped, abandoned
   * at `signal`, or not admitted. `hidden` is what the run is redacted of, as for `brokerFor`.
   */
  const runRoute = async (
    workflow: Enabled,
    token: string,
    request: RouteRequest,
    signal: AbortSignal,
    record: ReturnType<typeof recorder>,
    hidden: string[],
  ) => {
    const { botId, name } = workflow.revision
    const label = labelOf(workflow.revision)
    const redact = redactor(hidden)
    const event = `HTTP ${request.method}`
    // Disabling the revision ends its requests' waits too, so they stop counting against the
    // bot's route admissions. A shared user lookup still runs on for other requests.
    const stopped = AbortSignal.any([workflow.stop.signal, signal])
    const [botUser, modules] = await until(
      Promise.all([userFor(botId, token), modulesOf(workflow)]),
      stopped,
    )
    if (modules === undefined) return refuse(502, 'workflow_failed')
    const { client, release } = rest(botId, Redacted.make(token))
    const outcome = await isolates
      .run({
        botId,
        // Requests wait only for a process slot, never for each other.
        queue: `${botId}:${name}:route:${randomUUID()}`,
        botUser,
        modules,
        timeoutMs: ROUTE_TIMEOUT_MS,
        input: { request },
        signal: stopped,
        admitWithinMs: ROUTE_ADMISSION_MS,
        broker: brokerFor(workflow.revision, client, event, hidden),
      })
      .finally(release)
    if (outcome.outcome !== 'completed') {
      const reason = clippedError(redact(failure(outcome)))
      log(`${label} failed on ${event}: ${reason}`)
      void record(outcome.outcome, reason, 'logs' in outcome ? outcome.logs : [])
      return outcome.outcome === 'timed_out'
        ? refuse(504, 'workflow_timed_out')
        : refuse(502, 'workflow_failed')
    }
    const response = answer(outcome.result)
    if (response !== undefined) {
      void record('completed', null, outcome.logs)
      return response
    }
    const malformed = 'The fetch handler answered with a malformed response.'
    log(`${label} failed on ${event}: ${malformed}`)
    void record('crashed', malformed, outcome.logs)
    return refuse(502, 'workflow_failed')
  }

  /**
   * Hand the event to each workflow that listens. Each run waits for the bot's profile and its
   * workflow's modules in the line of the queue it runs in, so every queue fills in the order
   * events came, and nothing that holds up one queue's preparation holds up another's.
   */
  const route = async (event: WorkflowEvent, receivedAt: number) => {
    const { t, d } = event.dispatch
    const kind = DISPATCHES.get(t)
    if (kind === undefined || ACTOR_OF.get(t)?.(d) === event.botId) return
    // Kept whether or not a workflow listens, so no later run signs in with a stale profile.
    const userBefore = t === 'USER_UPDATE' ? updateUser(event.botId, event.token, d) : undefined
    const matching = (await enabledFor(event.botId)).flatMap((workflow) => {
      if (!kind.events.some((name) => workflow.revision.events.includes(name))) return []
      const dispatch = visibleTo(workflow.revision, kind, event)
      if (dispatch === undefined) return []
      return [{ workflow, dispatch, slice: visibleSlice(workflow.revision, event) }]
    })
    if (matching.length === 0) return
    const botUser = userBefore ?? userFor(event.botId, event.token)
    for (const { workflow, dispatch, slice } of matching) {
      const lines = enqueuing.get(workflow) ?? new Map<string, Promise<void>>()
      enqueuing.set(workflow, lines)
      const line = queueOf(dispatch)
      const enqueued = (lines.get(line) ?? Promise.resolve())
        .then(() => Promise.all([botUser, eventModulesOf(workflow)]))
        .then(([user, modules]) => {
          if (modules === undefined) return
          void run(
            event.botId,
            event.token,
            { event: dispatch, ...(slice && { slice }) },
            workflow,
            user,
            modules,
            receivedAt,
          )
        })
      const settled = enqueued.catch((error: unknown) =>
        log(`${labelOf(workflow.revision)} missed a ${t}: ${String(error)}`),
      )
      lines.set(line, settled)
      void settled.then(() => {
        if (lines.get(line) === settled) lines.delete(line)
      })
    }
  }

  /**
   * Run a scheduled revision on a tick or a scheduled call, if it still runs and its bot is
   * online.
   */
  const fireOn = async (
    { botId, name, revision }: Pick<EnabledRevision, 'botId' | 'name' | 'revision'>,
    trigger: WorkflowTrigger,
  ) => {
    const label = `Workflow ${name} (revision ${revision}) of bot ${botId}`
    const token = bots.tokenOf(botId)
    if (token === undefined) {
      log(`${label} skipped its ${causeOf(trigger)}: the bot is offline.`)
      return
    }
    const find = async () =>
      (await enabledFor(botId)).find(
        (entry) => entry.revision.name === name && entry.revision.revision === revision,
      )
    // Another bot host enabled the revision, so this one's list is stale.
    const workflow = (await find()) ?? (await refresh(botId).then(find))
    if (workflow === undefined) {
      log(`${label} skipped its ${causeOf(trigger)}: it no longer runs here.`)
      return
    }
    const [botUser, modules] = await Promise.all([userFor(botId, token), modulesOf(workflow)])
    if (modules !== undefined) await run(botId, token, trigger, workflow, botUser, modules)
  }

  /**
   * What an event's run needs loaded here: the revision's modules, or nothing when it runs on the
   * dispatch Worker, whose user Worker carries them.
   */
  const eventModulesOf = (workflow: Enabled) =>
    dispatch === undefined ? modulesOf(workflow) : Promise.resolve(NO_MODULES)

  /** Fire `trigger` on `workflow`, telling the operator when it could not. */
  const missable = (
    workflow: Pick<EnabledRevision, 'botId' | 'name' | 'revision'>,
    trigger: WorkflowTrigger,
  ) =>
    void fireOn(workflow, trigger).catch((error: unknown) =>
      log(
        `Workflow ${workflow.name} of bot ${workflow.botId} missed its ${causeOf(trigger)}: ${String(error)}`,
      ),
    )

  const scheduler = makeScheduler({
    storage,
    clock,
    online: (botId) => bots.tokenOf(botId) !== undefined,
    log,
    fire: (workflow, tick) => missable(workflow, { tick }),
    call: (schedule: DueSchedule) => missable(schedule, { scheduled: scheduledCall(schedule) }),
  })

  /** Load the revision once, on the dispatch Worker when there is one, calling nothing. */
  const loaded = (caller: WorkflowCaller, modules: ReadonlyArray<ScriptModule>) => {
    const queued = { botId: caller.botId, queue: `${caller.botId}:publish` }
    if (dispatch === undefined || dispatched === undefined) {
      return isolates.run({
        ...queued,
        botUser: caller.botUser,
        modules,
        timeoutMs: PROBE_TIMEOUT_MS,
        input: { probe: true },
        broker: refuseAll,
      })
    }
    const script = modules.find((module) => module.name === 'script.js')?.source ?? ''
    return dispatched.run(queued, async () => {
      const { outcome } = await dispatch.script(
        {
          kind: 'probe',
          botId: caller.botId,
          user: caller.botUser,
          script,
          grants: NO_GRANTS,
          timeoutMs: PROBE_TIMEOUT_MS,
        },
        NEVER,
      )
      return outcome
    })
  }

  const probe = async (caller: WorkflowCaller, modules: ReadonlyArray<ScriptModule>) => {
    const outcome = await loaded(caller, modules)
    if (outcome.outcome !== 'completed') {
      throw invalid(`The workflow did not load: ${failure(outcome)}`)
    }
    return outcome.result as {
      readonly events: ReadonlyArray<string>
      readonly intents: number
      readonly route: boolean
      readonly schedules: ReadonlyArray<unknown>
    }
  }

  return {
    publish: async (
      caller,
      { name, source, grants, dependencies = {}, lockfile, database = false, activity, ...input },
    ) => {
      if (!WORKFLOW_NAME.test(name)) {
        throw invalid(
          'The name is not valid.',
          'name: use 1 to 63 lowercase letters, digits, and dashes, starting with a letter or digit.',
        )
      }
      if (activity !== undefined && activities === undefined) {
        throw invalid(
          'Discord Activities need workflows to run on Workers for Platforms, and this relay runs them on self-hosted runners or serves no Activity host.',
        )
      }
      const checked = activity === undefined ? undefined : activityFiles(activity)
      if (checked !== undefined && 'refusal' in checked) {
        throw invalid(`activity: ${checked.refusal}`)
      }
      const declaredSecrets = [...new Set(input.secrets)].sort()
      if (declaredSecrets.length > MAX_SECRETS) {
        throw invalid(`The workflow declares more than ${MAX_SECRETS} secrets.`)
      }
      const misnamed = declaredSecrets.filter((secret) => !SECRET_NAME.test(secret))
      if (misnamed.length > 0) {
        throw invalid(`Secret names ${misnamed.join(', ')} are not valid.`, SECRET_NAME_HINT)
      }
      if (declaredSecrets.includes(ACTIVITY_CLIENT_SECRET)) {
        throw invalid(
          `${ACTIVITY_CLIENT_SECRET} is the application's client secret, which only Textile's Activity sign-in reads; no workflow can.`,
          `secrets: leave out ${ACTIVITY_CLIENT_SECRET}.`,
        )
      }
      if (Buffer.byteLength(source) > SOURCE_LIMIT_BYTES) {
        throw invalid(`The source exceeds ${SOURCE_LIMIT_BYTES} bytes.`)
      }
      const { bundle, packages } = await buildRevision(bundler, {
        source,
        dependencies,
        ...(lockfile === undefined ? {} : { lockfile }),
      })
      const declared = await probe(caller, await withRuntime(bundle))
      const supported = (event: string) => WORKFLOW_EVENTS.has(event) || event === SCHEDULE_EVENT
      const unsupported = declared.events.filter(
        (event) => !supported(event) && !SILENT_EVENTS.has(event),
      )
      if (unsupported.length > 0) {
        throw invalid(
          `Workflows can't listen for ${unsupported.join(', ')}.`,
          `source: listen for ${[...WORKFLOW_EVENTS].join(', ')}.`,
        )
      }
      const unknownIntents = declared.intents & ~KNOWN_INTENTS
      if (unknownIntents !== 0) {
        throw invalid(
          `The client declares intent bits Discord does not define: ${unknownIntents}.`,
          'source: use GatewayIntentBits names in the Client options.',
        )
      }
      const schedules = checkSchedules(declared.schedules)
      const events = declared.events.filter(supported)
      if (events.length === 0 && !declared.route) {
        throw invalid(
          'The workflow listens for no Gateway events or schedules, and has no fetch handler.',
          `source: add a listener with client.on(), for one of ${[...WORKFLOW_EVENTS].join(', ')}, or ${SCHEDULE_EVENT}; or answer HTTP requests with export default { fetch(request) { ... } }.`,
        )
      }
      return storage.publishWorkflow({
        botId: caller.botId,
        name,
        source,
        bundle,
        packages,
        grants,
        events,
        intents: declared.intents,
        route: declared.route,
        schedules,
        secrets: declaredSecrets,
        database,
        ...(checked === undefined ? {} : { activity: checked.files }),
        actorId: caller.actorId,
      })
    },

    activityTarget: activityTargetOf,

    queryDatabase: async (caller, query) => {
      if (dispatch === undefined) {
        throw invalid(
          "The bot's database needs workflows to run on Workers for Platforms, and this relay runs them on self-hosted runners.",
        )
      }
      try {
        return await dispatch.query({ ...query, botId: caller.botId })
      } catch (error) {
        if (error instanceof DatabaseRefusal) throw invalid(error.message)
        throw error
      }
    },

    setSecret: async (caller, name, value) => {
      if (!SECRET_NAME.test(name))
        throw invalid(`Secret name ${name} is not valid.`, SECRET_NAME_HINT)
      if (value === '' || Buffer.byteLength(value) > SECRET_VALUE_LIMIT_BYTES) {
        throw invalid(`A secret's value takes 1 to ${SECRET_VALUE_LIMIT_BYTES} bytes.`)
      }
      await secrets.set(caller.botId, name, value)
    },

    deleteSecret: async (caller, name) => {
      if (!(await secrets.delete(caller.botId, name))) {
        throw invalid(`No secret is named ${name}.`, 'name: list secrets with discord_secret_list.')
      }
    },

    listSecrets: (botId) => secrets.list(botId),

    list: async (botId) => {
      const [workflows, running, scheduled, changes] = await Promise.all([
        storage.listWorkflows(botId),
        storage.enabledRevisions(botId),
        storage.pendingSchedules(botId, SCHEDULES_LISTED),
        storage.workflowChanges(botId, 20),
      ])
      return {
        workflows: workflows.map(({ name, latestRevision }) => {
          const revision = running.find((r) => r.name === name)
          return {
            name,
            latestRevision,
            enabled:
              revision === undefined
                ? null
                : {
                    revision: revision.revision,
                    events: revision.events,
                    intents: intentNames(revision.intents),
                    route: revision.route ? routePath(botId, name) : null,
                    schedules: revision.schedules,
                    grants: revision.grants,
                    packages: revision.packages,
                    secrets: revision.secrets,
                    database: revision.database,
                    activity: revision.activity ? activityTargetOf(botId, name) : null,
                  },
          }
        }),
        scheduled: { pending: scheduled.total, soonest: scheduled.soonest },
        changes,
      }
    },

    enable: async (caller, name, requested, applicationFlags) => {
      const revision = await storage.loadWorkflowRevision(caller.botId, name, requested)
      if (revision === undefined) {
        throw invalid(
          requested === undefined
            ? `No workflow is named ${name}.`
            : `Workflow ${name} has no revision ${requested}.`,
          'name: list workflows with discord_workflow_list.',
        )
      }
      const refused = PRIVILEGED.filter(
        ([, intent, flags]) =>
          (revision.intents & intent) !== 0 && (applicationFlags & flags) === 0,
      ).map(([intent]) => intent)
      if (refused.length > 0) {
        throw invalid(
          `Discord would refuse this bot's ${refused.join(' and ')} intent.`,
          `Turn on ${refused.join(' and ')} under Bot → Privileged Gateway Intents in the Discord Developer Portal, then enable the workflow again.`,
        )
      }
      if (revision.secrets.length > 0) {
        const set = new Set((await secrets.list(caller.botId)).map((secret) => secret.name))
        const unset = revision.secrets.filter((secret) => !set.has(secret))
        if (unset.length > 0) {
          throw invalid(
            `The workflow reads secrets that are not set: ${unset.join(', ')}.`,
            'Set each with discord_secret_set, then enable the workflow again.',
          )
        }
      }
      const enabled = await storage.setEnabledRevision(
        caller.botId,
        name,
        revision.revision,
        caller.actorId,
        new Date(clock.date()),
      )
      if (!enabled) throw invalid(`No workflow is named ${name}.`)
      await refresh(caller.botId)
      // Uploaded now, so its first event, an interaction most of all, doesn't wait for it. The
      // dispatch Worker uploads on first use too, so a failure here only costs that run time.
      await dispatch
        ?.deploy({
          botId: caller.botId,
          workflowId: revision.workflowId,
          revision: revision.revision,
        })
        .catch((error: unknown) =>
          log(`${labelOf(revision)} was not uploaded ahead of its first run: ${String(error)}`),
        )
      return revision
    },

    disable: async (caller, name) => {
      const disabled = await storage.setEnabledRevision(
        caller.botId,
        name,
        null,
        caller.actorId,
        new Date(clock.date()),
      )
      if (!disabled) {
        throw invalid(`No workflow is named ${name}.`)
      }
      await refresh(caller.botId)
    },

    delete: async (caller, name) => {
      if (!(await storage.deleteWorkflow(caller.botId, name, caller.actorId))) {
        throw invalid(`No workflow is named ${name}.`)
      }
      await refresh(caller.botId)
    },

    runs: (botId, query) =>
      storage.workflowRuns(botId, { ...query, since: new Date(now() - RUN_RETENTION_MS) }),

    dispatch: (event) => {
      // A receipt in this host's future, from another host's skewed clock, never adds time.
      const receivedAt = Math.min(event.receivedAt ?? now(), now())
      const next = (routing.get(event.botId) ?? Promise.resolve())
        .then(() => route(event, receivedAt))
        .catch((error: unknown) =>
          log(`Bot ${event.botId}'s ${event.dispatch.t} reached no workflow: ${String(error)}`),
        )
      routing.set(event.botId, next)
    },

    serve: async (botId, name, request, signal) => {
      const token = bots.tokenOf(botId)
      if (token === undefined) return offline(botId, name, signal)
      const waiting = serving.get(botId) ?? 0
      if (waiting >= ROUTE_REQUESTS_PER_BOT) {
        return refuse(503, 'unavailable', { 'retry-after': '1' })
      }
      serving.set(botId, waiting + 1)
      let workflow: Enabled | undefined
      let record: ReturnType<typeof recorder> | undefined
      const event = `HTTP ${request.method}`
      const hidden = [token]
      const redact = redactor(hidden)
      try {
        workflow = await enabledRoute(botId, name, signal)
        if (workflow === undefined) return refuse(404, 'not_found')
        record = recorder(workflow.revision, event, new Date(now()), redact)
        return await runRoute(workflow, token, request, signal, record, hidden)
      } catch (error) {
        // Replaced, disabled, or deleted while waiting or running: a retry reaches the revision
        // that runs now, or a 404 once none does.
        if (workflow?.stop.signal.aborted && !signal.aborted) {
          return refuse(503, 'unavailable', { 'retry-after': '1' })
        }
        const reason = signal.aborted
          ? 'Its caller stopped waiting.'
          : clippedError(redact(String(error)))
        log(`Bot ${botId}'s workflow ${name} did not answer ${event}: ${reason}`)
        void record?.(signal.aborted ? 'timed_out' : 'skipped', reason, [])
        return signal.aborted
          ? refuse(504, 'workflow_timed_out')
          : refuse(503, 'unavailable', { 'retry-after': '1' })
      } finally {
        const left = (serving.get(botId) ?? 1) - 1
        if (left === 0) serving.delete(botId)
        else serving.set(botId, left)
      }
    },

    restore: async (owns = () => true) => {
      prune()
      const intents = new Map<string, number>()
      for (const { botId, intents: own } of await storage.enabledRevisions()) {
        // Bot hosts share the database; each holds only the bots it owns.
        if (!owns(botId)) continue
        intents.set(botId, (intents.get(botId) ?? 0) | own)
      }
      await Promise.all([...intents].map(([botId, all]) => bots.hold(botId, all)))
      // With the dispatch Worker, its cron trigger fires every bot's schedules instead.
      if (dispatch === undefined) scheduler.start(owns)
    },

    close: () => scheduler.close(),
  }
}
