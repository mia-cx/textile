import { randomUUID } from 'node:crypto'
import type { OperationEntry } from '@mia-cx/discord-catalog'
import { McpRequestContext, type Principal } from '@textile/core'
import type { DiscordRest } from '@textile/discord-api/relay'
import type { DueSchedule, EnabledRevision, Storage, WorkflowRunOutcome } from '@textile/storage'
import type { Bundler } from '@textile/workflow-bundle'
import { Effect, Redacted } from 'effect'
import { activityTarget } from './activities.ts'
import { type KvStore, makeBroker, type Presence, type ScheduleStore, storedKv } from './broker.ts'
import {
  bundleWorkflow,
  localBundler,
  type ScriptModule,
  scanSourceIn,
  withRuntime,
} from './bundle.ts'
import { type Dispatch, RevisionReplaced } from './dispatch.ts'
import { fetchPublic } from './egress.ts'
import { DISPATCHES, type GatewayDispatch, INTENT, SCHEDULE_EVENT } from './events.ts'
import type { ForwardedInteraction } from './grants.ts'
import {
  type EventInput,
  type GatewayEvent,
  type GatewaySlice,
  type IsolateHost,
  makeRunQueue,
  type RouteRequest,
  type WorkflowTrigger,
} from './isolate-host.ts'
import {
  labelOf,
  makeWorkflowManager,
  RUN_RETENTION_MS,
  type WorkflowCaller,
  type WorkflowManager,
} from './manage.ts'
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
import { type SecretVault, withSecrets } from './secrets.ts'

export { KV_KEY_LIMIT_BYTES, KV_LIMIT_BYTES } from './broker.ts'
export { intentNames, SCHEDULE_EVENT, WORKFLOW_EVENTS } from './events.ts'
export {
  MAX_SCHEDULES,
  MAX_SECRETS,
  RUN_RETENTION_MS,
  SCHEDULES_LISTED,
  type WorkflowCaller,
  type WorkflowListing,
} from './manage.ts'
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

const PROBE_TIMEOUT_MS = 10_000
/**
 * Runs one bot host may have posted to the dispatch Worker and not yet heard back from. Each is
 * an HTTP request, not a process, so far more than `isolates` runs.
 */
const DISPATCHED_AT_ONCE = 256
/** A run on the dispatch Worker loads nothing here: its user Worker carries its modules. */
const NO_MODULES: Promise<ReadonlyArray<ScriptModule>> = Promise.resolve([])
/** What a publish probe may call: nothing, wherever it loads. */
const NO_GRANTS = { operations: [], families: [], hosts: [], agents: [] }
/** A wait nobody cancels: a publish waits for its probe, which has a deadline of its own. */
const NEVER = new AbortController().signal
/**
 * How long this host remembers an event it ran. Past the minute a bot host keeps offering one, and
 * the 20 seconds or so until a dead host's shards resume elsewhere and Discord replays theirs.
 */
const DELIVERED_MS = 2 * 60 * 1000
/** How long a route request may wait for a process slot before it is turned away. */
const ROUTE_ADMISSION_MS = 2_000

const HOUR_MS = 60 * 60 * 1000
/** How often expired run records are deleted, at most. */
const PRUNE_INTERVAL_MS = HOUR_MS

/** A Gateway event for an online bot, with the token a run acts with. */
export interface WorkflowEvent {
  readonly botId: string
  readonly token: string
  readonly dispatch: GatewayEvent
  /**
   * Names the event, the same each time it arrives: when a bot host offers it again, or Discord
   * replays it. Missing from a bot host from before events had one.
   */
  readonly id?: string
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
  /**
   * As `hold`, for a change already stored: records here whether enabled workflows hold the bot,
   * writing nothing, so following storage never echoes back to it.
   */
  readonly follow: (botId: string, intents: number | undefined) => void
  /** Rejects when the bot is offline. */
  readonly updatePresence: (botId: string, presence: Presence) => Promise<void>
  /** The token of a bot this host serves, which route requests and schedules act with. */
  readonly tokenOf: (botId: string) => string | undefined
  /** Whether enabled workflows hold this bot here, even while Discord has it offline. */
  readonly holds: (botId: string) => boolean
}

/**
 * Where a host's agent code runs: in its own workerd, or, with the dispatch Worker, never on this
 * host. As user Workers there, the dispatch Worker records the runs, serves the routes, and fires
 * the schedules, while this host decides which workflows hear each event and keeps their order.
 */
type Execution =
  | { readonly isolates: IsolateHost; readonly dispatch?: undefined }
  | { readonly dispatch: Dispatch; readonly isolates?: undefined }

export type WorkflowHostOptions = Execution & {
  readonly storage: Storage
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

/** A bot host's workflows: what agents manage, and the runs this host makes of them. */
export interface WorkflowHost extends WorkflowManager {
  /**
   * Run every enabled workflow that listens for this event. Events of one guild run in order, and
   * so do its clicks and modal submits, apart from them.
   */
  readonly dispatch: (event: WorkflowEvent) => void
  /**
   * Answer a request to an enabled workflow's route with its fetch handler, abandoning it once
   * `signal` aborts. Every failure is a bare status: 404 for a bot this host doesn't hold or a
   * workflow that isn't enabled or has no route, 503 while busy, while an enabled route's bot is
   * offline, or when it stops mid-request, 504 past a deadline, and 502 when the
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
  /**
   * Read a bot's enabled revisions again after a change made elsewhere, which storage pushed, so
   * its events reach the revisions that run now; with no bot, every bot's, as after the push was
   * lost. Writes nothing.
   */
  readonly reload: (botId?: string) => Promise<void>
  /** Stop firing schedules. */
  readonly close: () => Promise<void>
  /** Resolves once every event, tick, and scheduled call this host accepted has run. */
  readonly settled: () => Promise<void>
}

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
  /**
   * Aborted once the workflow stops running: its waiting events never start, running ones end. Its
   * next revision shares it, since an update stops nothing.
   */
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

/** What names one revision, and its bot and workflow in logs. */
type NamedRevision = Pick<EnabledRevision, 'botId' | 'workflowId' | 'name' | 'revision'>

/** Identifies a revision across a delete and a republish under the same name. */
const revisionKey = ({ workflowId, revision }: NamedRevision) => `${workflowId}:${revision}`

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

/** What a revision hears of an event, or undefined when it doesn't listen for it. */
const heardBy = (revision: EnabledRevision, event: WorkflowEvent): EventInput | undefined => {
  const kind = DISPATCHES.get(event.dispatch.t)
  if (kind === undefined || !kind.events.some((name) => revision.events.includes(name))) {
    return undefined
  }
  const dispatch = visibleTo(revision, kind, event)
  if (dispatch === undefined) return undefined
  const slice = visibleSlice(revision, event)
  return { event: dispatch, ...(slice && { slice }) }
}

/** The parts of a slice the bot host's guild cache fills, which discord.js caches under Guilds. */
const GUILD_STATE: ReadonlyArray<keyof GatewaySlice> = ['guild', 'channel', 'parent', 'me']

/**
 * What a revision may see of an event's cache slice: what discord.js would have cached with its
 * intents. Guilds, their roles and channels, and the bot's own member need Guilds; another cached
 * member needs GuildMembers, and their voice state GuildVoiceStates, with Guilds for its channel.
 * The channel's type needs none, as a message's payload names it too. The old message comes with
 * the event itself, so its intent already holds; in a guild, its content follows `visibleMessage`
 * without MessageContent. The cache keeps no presences. The packet's own fields are untouched.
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
    ...(has(INTENT.GuildVoiceStates) ? (['voiceState'] as const) : []),
    ...(has(INTENT.Guilds) && has(INTENT.GuildVoiceStates) ? (['voiceChannel'] as const) : []),
  ]
  const visible: GatewaySlice = {
    ...Object.fromEntries(keys.flatMap((key) => (slice[key] ? [[key, slice[key]]] : []))),
    ...(slice.channelType !== undefined && { channelType: slice.channelType }),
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
  const _activityTargetOf = (botId: string, name: string) =>
    activities === undefined ? null : activityTarget(activities, botId, name)
  /** The order and admission of runs posted to the dispatch Worker, as `isolates` keeps its own. */
  const dispatched = makeRunQueue(DISPATCHED_AT_ONCE)
  /** Each bot's enabled revisions, compiled once and dropped whenever they change. */
  const enabled = new Map<string, Promise<ReadonlyArray<Enabled>>>()
  /** Routing for one bot runs in event order, so its workflows' lines fill in event order. */
  const routing = new Map<string, Promise<void>>()
  /** The last event of each line, by its workflow and queue, which the next one waits for. */
  const lines = new Map<string, Promise<void>>()
  /** Refreshes for one bot run in order, so the last change decides what the bot host holds. */
  const refreshing = new Map<string, Promise<void>>()
  /**
   * Each bot's own user, which its isolates report as `client.user`, by the token it was read
   * with. A resumed session brings no READY to read it from.
   */
  const users = new Map<string, { readonly token: string; readonly user: Promise<unknown> }>()

  /**
   * Read the bot's enabled revisions. A revision still enabled keeps its entry from `previous`, and
   * a workflow's next revision takes its stop signal over, so a later change stops the runs of both.
   */
  const load = (botId: string, previous: ReadonlyArray<Enabled> = []) => {
    const kept = new Map(previous.map((entry) => [revisionKey(entry.revision), entry]))
    const stops = new Map(previous.map(({ revision, stop }) => [revision.workflowId, stop]))
    const list = storage.enabledRevisions(botId).then((revisions) =>
      revisions.map(
        (revision) =>
          kept.get(revisionKey(revision)) ?? {
            revision,
            modules: dispatch === undefined ? compile(storage, revision) : NO_MODULES,
            stop: stops.get(revision.workflowId) ?? new AbortController(),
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

  const intentsOf = (revisions: ReadonlyArray<{ readonly intents: number }>) =>
    revisions.length === 0 ? undefined : revisions.reduce((all, { intents }) => all | intents, 0)

  /**
   * Point the dispatcher at the bot's enabled revisions after a change, stopping every run of a
   * workflow that no longer runs, and tell `point` which intents hold the bot now. With
   * `onlyLoaded`, a bot with nothing loaded here stays unloaded until its first event, so a bot
   * host never downloads the bundles of a bot it doesn't serve.
   */
  const repoint = (
    botId: string,
    point: (botId: string, intents: number | undefined) => Promise<void> | void,
    onlyLoaded = false,
  ) => {
    const done = (refreshing.get(botId) ?? Promise.resolve()).then(async () => {
      const loaded = enabled.get(botId)
      if (loaded === undefined && onlyLoaded)
        return point(botId, intentsOf(await storage.enabledRevisions(botId)))
      const previous = (await loaded?.catch(() => undefined)) ?? []
      const revisions = await load(botId, previous).catch((error: unknown) => {
        // The change is stored, but which revisions still run is unknown: stop them all, and let
        // the next event start the ones that are enabled afresh.
        for (const entry of previous) entry.stop.abort()
        throw error
      })
      const running = new Set(revisions.map(({ revision }) => revision.workflowId))
      for (const { revision, stop } of previous) if (!running.has(revision.workflowId)) stop.abort()
      await point(botId, intentsOf(revisions.map(({ revision }) => revision)))
    })
    refreshing.set(
      botId,
      done.catch(() => {}),
    )
    return done
  }

  /** After this host's own change: the bot host holds the bot as the change says. */
  const refresh = (botId: string) => repoint(botId, bots.hold)

  /**
   * After a change made elsewhere, such as by central, which storage pushed: read it, writing
   * nothing. With no bot, every bot with enabled workflows or a cached list is read again.
   */
  const reload = async (botId?: string) => {
    if (botId !== undefined) return repoint(botId, bots.follow, true)
    const stored = (await storage.enabledRevisions()).map((revision) => revision.botId)
    await Promise.all(
      [...new Set([...stored, ...enabled.keys()])].map((id) =>
        repoint(id, bots.follow, true).catch((error: unknown) =>
          log(`Bot ${id}'s workflows were not read again: ${String(error)}`),
        ),
      ),
    )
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
  /**
   * Delete expired run records and lapsed client grants, at most once an interval. Every bot host
   * does, harmlessly.
   */
  const prune = () => {
    const at = now()
    if (at - prunedAt < PRUNE_INTERVAL_MS) return
    prunedAt = at
    storage
      .pruneWorkflowRuns(new Date(at - RUN_RETENTION_MS))
      .catch((error: unknown) => log(`Pruning workflow runs failed: ${String(error)}`))
    storage
      .pruneClientGrants()
      .catch((error: unknown) => log(`Pruning client grants failed: ${String(error)}`))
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
   * `receivedAt`, resolving once it ended. Rejects with `RevisionReplaced`, having run nothing, when
   * the dispatch Worker runs another revision by now.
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
    if (dispatch !== undefined) {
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
          if (error instanceof RevisionReplaced) throw error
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
    isolates: IsolateHost,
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

  /** When each event workflows heard here arrived, oldest first, for `DELIVERED_MS`. */
  const delivered = new Map<string, number>()

  /** Whether `event` arrives here for the first time, which it no longer does after this. */
  const isNew = ({ botId, id }: WorkflowEvent) => {
    if (id === undefined) return true
    const at = now()
    for (const [key, arrivedAt] of delivered) {
      if (at - arrivedAt < DELIVERED_MS) break
      delivered.delete(key)
    }
    const key = `${botId}:${id}`
    if (delivered.has(key)) return false
    delivered.set(key, at)
    return true
  }

  /**
   * Run a workflow on an event whose turn came, with whichever of its revisions runs now, if that
   * one listens for it. An update made elsewhere can reach this host late, so when the dispatch
   * Worker runs a newer revision, the bot's are read again and the event goes to that one.
   */
  const runTurn = async (
    event: WorkflowEvent,
    workflowId: string,
    botUser: Promise<unknown>,
    receivedAt: number,
  ) => {
    for (let replaced: number | undefined; ; ) {
      const workflow = (await enabledFor(event.botId)).find(
        ({ revision }) => revision.workflowId === workflowId,
      )
      const heard = workflow && heardBy(workflow.revision, event)
      if (workflow === undefined || heard === undefined) return
      const { revision } = workflow.revision
      if (revision === replaced) throw new Error('its running revision could not be read')
      const [user, modules] = await Promise.all([botUser, modulesOf(workflow)])
      if (modules === undefined) return
      try {
        return await run(event.botId, event.token, heard, workflow, user, modules, receivedAt)
      } catch (error) {
        if (!(error instanceof RevisionReplaced)) throw error
        replaced = revision
        await reload(event.botId)
      }
    }
  }

  /**
   * Hand the event to each workflow that listens, unless it already was. Each waits its turn in the
   * line it runs in, where one starts once the one before it ended, so nothing in one line holds up
   * another, and an update between two events takes effect at the second.
   */
  const route = async (event: WorkflowEvent, receivedAt: number) => {
    const { t, d } = event.dispatch
    if (ACTOR_OF.get(t)?.(d) === event.botId) return
    // Kept whether or not a workflow listens, so no later run signs in with a stale profile.
    const userBefore = t === 'USER_UPDATE' ? updateUser(event.botId, event.token, d) : undefined
    const listening = (await enabledFor(event.botId)).filter(
      ({ revision }) => heardBy(revision, event) !== undefined,
    )
    if (listening.length === 0 || !isNew(event)) return
    const botUser = userBefore ?? userFor(event.botId, event.token)
    // Each turn reports a failed lookup; one that waits must not leave it unhandled.
    botUser.catch(() => {})
    for (const { revision, stop } of listening) {
      const line = `${revision.workflowId}:${queueOf(event.dispatch)}`
      const ended = (lines.get(line) ?? Promise.resolve())
        // Disabled while it waited, it stays dropped, even once the workflow is enabled again.
        .then(() =>
          stop.signal.aborted
            ? undefined
            : runTurn(event, revision.workflowId, botUser, receivedAt),
        )
        .catch((error: unknown) => log(`${labelOf(revision)} missed a ${t}: ${String(error)}`))
      lines.set(line, ended)
      void ended.then(() => {
        if (lines.get(line) === ended) lines.delete(line)
      })
    }
  }

  /**
   * Run a scheduled workflow on a tick or a scheduled call, with the token its bot was online with
   * as the firing was claimed. An update since then moves the firing to the revision that runs now,
   * unless that one dropped the tick's schedule.
   */
  const fireOn = async (scheduled: NamedRevision, trigger: WorkflowTrigger, token: string) => {
    const { botId, name, revision } = scheduled
    const label = `Workflow ${name} (revision ${revision}) of bot ${botId}`
    const find = async (current: (entry: EnabledRevision) => boolean) =>
      (await enabledFor(botId)).find((entry) => current(entry.revision))
    const workflow =
      (await find((entry) => revisionKey(entry) === revisionKey(scheduled))) ??
      // Another revision was enabled, perhaps by another bot host, so this one's list may be stale.
      (await refresh(botId).then(() =>
        find(
          ({ workflowId, schedules }) =>
            workflowId === scheduled.workflowId &&
            (!('tick' in trigger) || schedules.includes(trigger.tick.cron)),
        ),
      ))
    if (workflow === undefined) {
      log(`${label} skipped its ${causeOf(trigger)}: it no longer runs here.`)
      return
    }
    const [botUser, modules] = await Promise.all([userFor(botId, token), modulesOf(workflow)])
    if (modules !== undefined) await run(botId, token, trigger, workflow, botUser, modules)
  }

  /** The ticks and scheduled calls running or waiting to. */
  const firing = new Set<Promise<void>>()

  /** Fire `trigger` on `workflow`, telling the operator when it could not. */
  const missable = (workflow: NamedRevision, trigger: WorkflowTrigger, token: string) => {
    const fired = fireOn(workflow, trigger, token).catch((error: unknown) =>
      log(
        `Workflow ${workflow.name} of bot ${workflow.botId} missed its ${causeOf(trigger)}: ${String(error)}`,
      ),
    )
    firing.add(fired)
    void fired.then(() => firing.delete(fired))
  }

  const scheduler = makeScheduler({
    storage,
    clock,
    tokenOf: bots.tokenOf,
    log,
    fire: (workflow, tick, token) => missable(workflow, { tick }, token),
    call: (schedule: DueSchedule, token) =>
      missable(schedule, { scheduled: scheduledCall(schedule) }, token),
  })

  /** Each bot's last change to its workflows, which the next one waits for. */
  const changing = new Map<string, Promise<unknown>>()
  const inTurn = <A>(botId: string, work: () => Promise<A>): Promise<A> => {
    const done = (changing.get(botId) ?? Promise.resolve()).then(work)
    const ended = done.catch(() => {})
    changing.set(botId, ended)
    void ended.then(() => {
      if (changing.get(botId) === ended) changing.delete(botId)
    })
    return done
  }

  /** Load the revision once, on the dispatch Worker when there is one, calling nothing. */
  const loaded = async (caller: WorkflowCaller, script: string) => {
    const queued = { botId: caller.botId, queue: `${caller.botId}:publish` }
    if (dispatch === undefined) {
      return isolates.run({
        ...queued,
        botUser: caller.botUser,
        modules: await withRuntime(script),
        timeoutMs: PROBE_TIMEOUT_MS,
        input: { probe: true },
        broker: refuseAll,
      })
    }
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

  return {
    ...makeWorkflowManager({
      storage,
      bundler,
      probe: loaded,
      inTurn,
      scan: scanSourceIn,
      secrets,
      dispatch,
      activityHost,
      now,
      log,
      changed: refresh,
    }),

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
      if (dispatch !== undefined) {
        // It knows the bot's routes, admits each request, and records its run.
        return dispatch.route({ botId, name, request }, signal).catch((error: unknown) => {
          if (signal.aborted) return refuse(504, 'workflow_timed_out')
          log(`Bot ${botId}'s workflow ${name} did not answer HTTP ${request.method}: ${error}`)
          return refuse(503, 'unavailable', { 'retry-after': '1' })
        })
      }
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
        return await runRoute(isolates, workflow, token, request, signal, record, hidden)
      } catch (error) {
        // Disabled or deleted while waiting or running: a retry gets a 404.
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

    reload,

    close: () => scheduler.close(),

    settled: async () => {
      // Routing an event fills the lines, so the lines are only complete after it.
      await Promise.all(routing.values())
      while (lines.size > 0 || firing.size > 0) {
        await Promise.all([...lines.values(), ...firing])
      }
    },
  }
}
