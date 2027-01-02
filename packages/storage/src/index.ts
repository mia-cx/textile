import { randomUUID } from 'node:crypto'
import type {
  CommandName,
  DeclaredCommand,
  RegisteredCommand,
  WorkflowCommands,
} from './commands.ts'
import type { InvitedPerson, InviteLink, InviteState, NewInviteLink, OwnInvite } from './invites.ts'
import type { RepositoryToken, StoredRepository } from './repositories.ts'
import type { SealedFor } from './terms.ts'
import type { UsageDay, UsageTotals } from './usage.ts'
import {
  ANSWERS_PARAM,
  decode,
  encode,
  FEED_PATH,
  RPC_PATH,
  type ServersAnswer,
  type ServersQuestion,
  type ShardServers,
} from './wire.ts'

export {
  type CommandName,
  commandLabel,
  type DeclaredCommand,
  type RegisteredCommand,
  type WorkflowCommands,
} from './commands.ts'
export type { InviteState } from './invites.ts'
export {
  type DeployLimit,
  REPOSITORIES_KEPT,
  type RepositoryToken,
  repositoryContext,
  repositoryOf,
  type StoredRepository,
  type TrustedRepository,
} from './repositories.ts'
export { type RevisionTerms, type SealedFor, sealContext, termsOf } from './terms.ts'
export type { UsageDay, UsageMetric, UsageTotals } from './usage.ts'
export type { ShardServers } from './wire.ts'

/**
 * What a workflow revision may do: catalog operation IDs, operation families, outbound hosts, and
 * the connected agents it may send messages to, by name.
 */
export interface WorkflowGrants {
  readonly operations: ReadonlyArray<string>
  readonly families: ReadonlyArray<string>
  readonly hosts: ReadonlyArray<string>
  readonly agents: ReadonlyArray<string>
}

/** How many of a workflow's most recent revisions it keeps, besides its enabled one. */
export const REVISIONS_KEPT = 30

/** The lease a bot host runs a bot's shard under, which carries the shard's state. */
export const shardLease = (botId: string, shardId: number) => `shard:${botId}:${shardId}`

/** Discord sends a server's events on shard (guild_id >> 22) % shard_count. */
export const shardOfGuild = (guildId: string, shardCount: number) =>
  Number((BigInt(guildId) >> 22n) % BigInt(shardCount))

/**
 * What a shard's bot host last saw of its Gateway connection: `connecting` until a new session
 * starts, `resuming` until an earlier one does, `ready` once either did, and `disconnected` while
 * it waits to connect again.
 */
export type ShardState = 'connecting' | 'ready' | 'resuming' | 'disconnected'

/** One immutable revision of a bot's workflow. */
export interface WorkflowRevision {
  /** Stable across revisions; a workflow deleted and published again gets a new one. */
  readonly workflowId: string
  readonly botId: string
  readonly name: string
  readonly revision: number
  readonly source: string
  /** The source bundled with its dependencies; null for revisions stored before bundles were. */
  readonly bundle: string | null
  /** Every npm package the bundle was built with, as `name@version`, sorted. */
  readonly packages: ReadonlyArray<string>
  readonly grants: WorkflowGrants
  /** The discord.js events its clients listen for. */
  readonly events: ReadonlyArray<string>
  /** The Gateway intents its clients declare, as a bitfield. */
  readonly intents: number
  /** Whether it answers its inbound HTTP route. */
  readonly route: boolean
  /** The cron expressions its clients declare, in UTC. */
  readonly schedules: ReadonlyArray<string>
  /** The application commands its clients declare, which enabling it registers. */
  readonly commands: ReadonlyArray<DeclaredCommand>
  /** The names of the bot's secrets its runs may read. */
  readonly secrets: ReadonlyArray<string>
  /** Whether its runs use the bot's D1 database, which its user Worker binds as `DB`. */
  readonly database: boolean
  /** Whether it carries a Discord Activity's static files, read with `loadActivityFiles`. */
  readonly activity: boolean
  /** Its terms (`RevisionTerms`), sealed as it was published; null for one from before seals. */
  readonly seal: string | null
  /** The Discord user ID of the human who published it, or who trusted the repository that did. */
  readonly publishedBy: string
  readonly publishedAt: Date
  /** The GitHub repository and commit it was deployed from, as `owner/name@sha`, or null. */
  readonly commit: string | null
}

export type SettingType = 'string' | 'integer' | 'boolean' | 'user' | 'channel' | 'role'
type SettingItem = string | number | boolean
/** A setting's value: one item, or a list of them. Role, channel, and user settings hold IDs. */
export type SettingValue = SettingItem | ReadonlyArray<SettingItem>

/** One setting of a feature. */
export interface Setting {
  readonly type: SettingType
  readonly description: string
  readonly list: boolean
  /** Absent when none was declared, or one of another type. */
  readonly default?: SettingValue
  /** The characters a string or a typed list takes. */
  readonly maxLength?: number
}

/** A feature a revision declares with `defineSettings`, which people configure per server. */
export interface Feature {
  readonly name: string
  readonly description: string
  readonly settings: Readonly<Record<string, Setting>>
}

/** An enabled workflow and the features its revision declares. */
export interface DeclaredSettings {
  readonly workflowId: string
  readonly workflowName: string
  readonly features: ReadonlyArray<Feature>
}

/** Which bots with settings are in some servers, as the hosts running them say. */
export interface BotsInServers {
  /** Each bot that is in any of them, with those it is in. */
  readonly bots: ReadonlyArray<{ readonly botId: string; readonly servers: ReadonlyArray<string> }>
  /**
   * A bot that may be missing: no host could say for one of its shards, as while it moves between
   * hosts, or the bot isn't online yet.
   */
  readonly incomplete: boolean
}

/** A bot's workflow secret as listed: its name and when it was set, never its value. */
export interface SecretSummary {
  readonly name: string
  readonly setAt: Date
}

/** A workflow secret's token vault envelope. */
export interface SealedSecret {
  readonly name: string
  readonly sealedValue: string
}

/** Every stored envelope that starts with a prefix, the vault's mark of how it was sealed. */
export interface SealedEnvelopes {
  readonly tokens: ReadonlyArray<{ readonly botId: string; readonly sealedToken: string }>
  readonly secrets: ReadonlyArray<SealedSecret & { readonly botId: string }>
  readonly revisions: ReadonlyArray<SealedFor & { readonly seal: string }>
  readonly repositories: ReadonlyArray<{
    readonly botId: string
    readonly id: string
    readonly seal: string
  }>
}

/** A kept revision published before revisions were sealed. */
export interface UnsealedRevision
  extends SealedFor,
    Pick<WorkflowRevision, 'name' | 'publishedBy' | 'publishedAt'> {
  readonly enabled: boolean
}

/**
 * An enabled revision as `enabledRevisions` lists it: everything but its source and bundle, and its
 * commands, which `declaredCommands` reads.
 */
export interface EnabledRevision extends Omit<WorkflowRevision, 'source' | 'bundle' | 'commands'> {
  /**
   * Someone runs it on their own computer (`textile dev`), so its bot's broker object is asked for
   * that computer before its user Worker runs.
   */
  readonly developed?: true
}

/** A kept revision as a workflow's history lists it. */
export interface RevisionSummary
  extends Pick<WorkflowRevision, 'revision' | 'publishedBy' | 'publishedAt' | 'commit'> {
  /**
   * The name of the agent that published it, as its client registered it, so untrusted; null when
   * no client grant was recorded with it.
   */
  readonly client: string | null
}

/** An agent a person connected: the client they consented to, by the grant its credentials carry. */
export interface ClientGrant {
  readonly id: string
  /** What the client called itself when it registered, so untrusted. */
  readonly clientName: string
  readonly createdAt: Date
  /** To the minute; null before the client's first request. */
  readonly lastUsedAt: Date | null
  /** The bots it may act as without their tokens, and those it called Textile as with one, by ID. */
  readonly bots: ReadonlyArray<string>
}

/** A consent to record as a client grant. */
export interface NewClientGrant {
  readonly id: string
  readonly userId: string
  readonly clientId: string
  readonly clientName: string
  /** The bots the person let it act as with their stored tokens, by application ID; none if omitted. */
  readonly bots?: ReadonlyArray<string>
}

export interface WorkflowSummary {
  readonly name: string
  readonly latestRevision: number
  readonly enabledRevision: number | null
}

/** Where a change came from: an agent's tool call, a person on the dashboard, or a trusted repository. */
export type ChangeSource = 'agent' | 'dashboard' | 'github'

/** Who brought a bot's token, and where from. */
export interface TokenBringer {
  readonly actorId: string
  readonly via: ChangeSource
}

/**
 * A recorded change to a bot, the Discord user who made it, and where from: to a workflow, a
 * secret, a stored value, a schedule, the bot's database, its token, or whether it's kept online.
 */
export interface ChangeLogEntry {
  /** The workflow it changed, or null for a change to the whole bot. */
  readonly workflowName: string | null
  readonly action:
    | 'publish'
    | 'enable'
    | 'disable'
    | 'delete'
    | 'set-secret'
    | 'delete-secret'
    | 'set-value'
    | 'delete-value'
    | 'cancel-schedule'
    | 'write-database'
    | 'set-token'
    | 'keep-online'
    | 'go-offline'
    | 'set-settings'
    | 'reset-settings'
    | 'trust-repository'
    | 'untrust-repository'
    | 'develop'
  /** The revision published or enabled; null for every other change. */
  readonly revision: number | null
  /**
   * What it touched besides a workflow, never a value: a secret's name, a stored value's key, a
   * schedule's handler, a database write's statement and table, such as `INSERT INTO users`, or the
   * feature and server whose settings changed, such as `autorole in server 223456789012345678`.
   */
  readonly subject: string | null
  readonly actorId: string
  /** Null for a change recorded before sources were. */
  readonly via: ChangeSource | null
  /** The GitHub repository and commit it came from, as `owner/name@sha`, or null. */
  readonly commit: string | null
  readonly at: Date
}

/** How a workflow run ended. `skipped` runs never started, as when no process slot freed in time. */
export type WorkflowRunOutcome = 'completed' | 'threw' | 'timed_out' | 'crashed' | 'skipped'

/** One run of a workflow on one event. */
export interface WorkflowRun {
  readonly workflowId: string
  readonly revision: number
  /**
   * What it ran for: a Gateway dispatch, such as MESSAGE_CREATE, `schedule <cron>`, or `HTTP POST`
   * for a route request.
   */
  readonly event: string
  readonly outcome: WorkflowRunOutcome
  readonly error: string | null
  readonly logs: ReadonlyArray<string>
  readonly receivedAt: Date
  readonly finishedAt: Date
  /**
   * Whether the code on a developer's computer ran (`textile dev`), which can differ from the
   * revision's. Read back only when true.
   */
  readonly local?: boolean
}

/** A recorded run, as an agent reads it back. */
export interface RecordedWorkflowRun extends Omit<WorkflowRun, 'workflowId'> {
  readonly id: number
  readonly workflowName: string
}

export interface WorkflowRunQuery {
  /** One workflow's runs; every workflow's when omitted. */
  readonly name?: string
  /** Only runs that did not complete. */
  readonly failed?: boolean
  /** Runs that finished before this are expired, even before pruning removes them. */
  readonly since: Date
  readonly limit: number
}

/** Where a voice opt-out applies: one bot in one server, or every bot everywhere. */
export type VoiceOptOutScope =
  | { readonly botId: string; readonly guildId: string }
  | { readonly everywhere: true }

/**
 * A person's voice opt-out in `scope` changing. `optedOut: true` drops them now; `false` has
 * hosts look them up again.
 */
export interface VoiceOptOutChange {
  readonly scope: VoiceOptOutScope
  readonly userId: string
  readonly optedOut: boolean
}

/**
 * A bot's online state, token, Gateway intents, presence, or requests changed: read it again. The
 * storage Durable Object pushes one each time.
 */
export interface BotChange {
  readonly bot: string
  /**
   * Which revisions of the bot's workflows run changed too: one was enabled, disabled, or
   * deleted, wherever, so a bot host that caches them reads them again.
   */
  readonly workflows?: boolean
}

/** A bot waiting for a bot host to bring it online. */
export interface BotRequest {
  readonly botId: string
  /**
   * An agent call's token, sealed for bot hosts; null when the bot runs on its stored token: while
   * it is held online, or for an agent, `byAgent`.
   */
  readonly handoff: string | null
  /** An agent acts as the bot on its stored token, so it's wanted online whether or not it is held. */
  readonly byAgent?: boolean
}

/** Hears voice opt-out and bot changes as they commit. */
export interface StorageWatcher {
  readonly optOutChanged: (change: VoiceOptOutChange) => void
  readonly botChanged: (change: BotChange) => void
  /**
   * Listening started, first or after `lost`. Changes made before it were not heard; changes
   * from now on are, until `lost`.
   */
  readonly live: () => void
  /** Listening stopped: why its connection failed or dropped. It retries on its own. */
  readonly lost: (error: Error) => void
  /** Says which of `servers` the bots of this host's shards are in. Without it, it isn't asked. */
  readonly serversAmong?: (servers: ReadonlyArray<string>) => ShardServers
}

export interface PublishWorkflow {
  readonly botId: string
  readonly name: string
  readonly source: string
  readonly bundle: string
  readonly packages: ReadonlyArray<string>
  readonly grants: WorkflowGrants
  readonly events: ReadonlyArray<string>
  readonly intents: number
  readonly route: boolean
  readonly schedules: ReadonlyArray<string>
  /** None when omitted. */
  readonly commands?: ReadonlyArray<DeclaredCommand>
  /** The features it declares, read back with `declaredSettings`; none when omitted. */
  readonly settings?: ReadonlyArray<Feature>
  /** None when omitted. */
  readonly secrets?: ReadonlyArray<string>
  /** False when omitted. */
  readonly database?: boolean
  /** The Discord Activity's static files it carries; none when omitted. */
  readonly activity?: ReadonlyArray<ActivityFile>
  readonly actorId: string
  /** Where the publish came from, recorded with it; unrecorded when omitted. */
  readonly via?: ChangeSource
  /** The client grant of the agent that published it, recorded with it; none when omitted. */
  readonly grantId?: string | undefined
  /** The repository and commit it was deployed from, recorded with it; none when omitted. */
  readonly commit?: string | undefined
}

/** One static file of a revision's Discord Activity. */
export interface ActivityFile {
  /** Where it is served, below the Activity's root, with a leading slash: `/index.html`. */
  readonly path: string
  readonly contentType: string
  /** Its bytes, in base64. */
  readonly base64: string
}

/** An enabled workflow revision that runs on schedules, and how far they have fired. */
export interface ScheduledWorkflow {
  readonly botId: string
  readonly workflowId: string
  readonly name: string
  readonly revision: number
  readonly schedules: ReadonlyArray<string>
  /** Every tick up to this instant has fired, or fell before the revision was enabled. */
  readonly cursor: Date
}

/** Work a workflow's code scheduled with `schedule()`: a call of one of its top-level exports. */
export interface WorkflowSchedule {
  readonly id: string
  readonly workflowId: string
  /** The name of the top-level export it calls. */
  readonly handler: string
  /** What it calls the handler with, as JSON text. */
  readonly payload: string
  /** The five-field cron, in UTC, it repeats on; null for a one-off. */
  readonly cron: string | null
  readonly dueAt: Date
}

/** A due schedule of an enabled workflow, with the revision that runs it. */
export interface DueSchedule extends WorkflowSchedule {
  readonly botId: string
  readonly name: string
  readonly revision: number
}

/**
 * A pending schedule as a bot's listing shows it: its payload's size, never the payload, which
 * can carry a secret or an interaction token.
 */
export interface PendingSchedule extends Omit<WorkflowSchedule, 'workflowId' | 'payload'> {
  readonly workflowName: string
  /** The payload's size as JSON, in UTF-8 bytes. */
  readonly payloadBytes: number
}

/**
 * What bot hosts store, in the storage Worker on Cloudflare: leases and Gateway sessions in its
 * Durable Object, the rest in D1. Every workflow change records its actor in the same transaction.
 * Times are milliseconds since the epoch on the caller's clock.
 */
export interface Storage {
  /**
   * Insert or replace a bot's token vault envelope, with its token's mark. A replaced token ends
   * the bot's sessions and takes it offline, since Discord ends them too.
   */
  readonly storeSealedToken: (
    botId: string,
    sealedToken: string,
    tokenMark: string,
  ) => Promise<void>
  /**
   * Record an agent call with the token marked `tokenMark`. An online bot with that token stays
   * online until at least `until`; otherwise, unless Discord refused that token, a bot host is
   * asked to bring the bot online with `handoff`, the token sealed for bot hosts. Resolves whether
   * one was asked with this call's `handoff`. With `verified`, the token was checked with Discord
   * as the bot's, and a later unchecked call doesn't replace the request while it waits.
   * A token other than the stored one, brought `by` someone, is logged as their token change once
   * a bot host, which checks it with Discord first, stores it with `storeSealedToken`.
   */
  readonly useBot: (
    botId: string,
    tokenMark: string,
    handoff: string,
    until: number,
    verified?: boolean,
    by?: TokenBringer,
  ) => Promise<boolean>
  /**
   * Take every waiting request: each `useBot` that asked for a host, and each offline bot that a
   * workflow change left held. No other host takes them too, until `lease.until`: one not finished
   * by then with `finishBotRequest`, as when its host stopped, waits to be taken again. Without
   * `lease`, a request is gone once taken.
   */
  readonly takeBotRequests: (lease?: {
    readonly now: number
    readonly until: number
  }) => Promise<ReadonlyArray<BotRequest>>
  /**
   * Remove `request`, taken until `until`, as dealt with. One that changed since, as by a newer
   * token, stays for a host to take.
   */
  readonly finishBotRequest: (request: BotRequest, until: number) => Promise<void>
  /** Give a token stored before tokens had marks its mark, if `sealedToken` is still stored. */
  readonly markToken: (botId: string, sealedToken: string, tokenMark: string) => Promise<void>
  /**
   * Replace the envelope `from` with `to`, which seals the same token anew, if `from` is still
   * stored. Unlike `storeSealedToken`, the bot keeps its online state and sessions.
   */
  readonly resealToken: (botId: string, from: string, to: string) => Promise<void>
  readonly loadBot: (botId: string) => Promise<StoredBot | undefined>
  /**
   * Record that `userId` called with the bot's token marked `tokenMark`, replacing their older link,
   * and, with `grantId`, that their agent holding that client grant used the bot.
   */
  readonly linkBot: (
    userId: string,
    botId: string,
    tokenMark: string,
    grantId?: string,
  ) => Promise<void>
  /** Record a consent. One already recorded stays as it is, revoked or not, its bots included. */
  readonly createClientGrant: (grant: NewClientGrant) => Promise<void>
  /**
   * The bots `userId`'s client grant `id` may act as with their stored tokens, by application ID;
   * none once it's revoked. It only limits: whether the person manages each bot is Discord's word.
   */
  readonly grantedBots: (id: string, userId: string) => Promise<ReadonlyArray<string>>
  /**
   * Record that the agent holding `userId`'s client grant `id` acts as a bot with its stored token.
   * An online bot stays online until at least `until`; for an offline one, unless Discord refused
   * its token, a bot host is asked to bring it online on that token.
   */
  readonly useGrantedBot: (
    id: string,
    userId: string,
    botId: string,
    until: number,
  ) => Promise<void>
  /**
   * Whether client grant `id` is `userId`'s and not revoked, recording its use, at most once a
   * minute, when it is.
   */
  readonly useClientGrant: (id: string, userId: string) => Promise<boolean>
  /** Replace the copy of central's allowlist that `isAllowedUser` reads with `userIds`. */
  readonly setAllowedUsers: (userIds: ReadonlyArray<string>) => Promise<void>
  /**
   * Whether `userId` has access: central's allowlist names them, or they joined by invite and weren't
   * removed. True for anyone until central first wrote its list here.
   */
  readonly isAllowedUser: (userId: string) => Promise<boolean>
  /**
   * Whether `userId` joined by invite and wasn't removed: central's half of the same answer, for
   * someone its own list, which is newer than the copy here, doesn't name.
   */
  readonly isInvited: (userId: string) => Promise<boolean>
  readonly inviteState: (code: string) => Promise<InviteState>
  /**
   * Let `userId` in by the link `code`, if it's open, which spends one of its invites. Resolves
   * whether they are in by invite now. Someone who already was spends nothing, and someone removed
   * stays out.
   */
  readonly useInvite: (code: string, userId: string) => Promise<boolean>
  /** `userId`'s own link, made on first use. */
  readonly ownInvite: (userId: string) => Promise<OwnInvite>
  /** Stop `userId`'s own link and make a new one, for the invites they have left. */
  readonly replaceInvite: (userId: string) => Promise<void>
  /** Make a link of the owner's. Resolves to its code, or to undefined when the name was ever used. */
  readonly makeInviteLink: (link: NewInviteLink) => Promise<string | undefined>
  /** Turn off the owner's link `name`. False when there is none. */
  readonly stopInviteLink: (name: string) => Promise<boolean>
  /** The links the owner made, oldest first. */
  readonly inviteLinks: () => Promise<ReadonlyArray<InviteLink>>
  /** Everyone who joined by invite or was removed, oldest first. */
  readonly invitedPeople: () => Promise<ReadonlyArray<InvitedPerson>>
  /**
   * Take away the access `userId` got by invite, and refuse them any other. Central's allowlist still
   * lets in someone it names. Resolves whether they had joined by invite.
   */
  readonly removePerson: (userId: string) => Promise<boolean>
  /**
   * Undo `removePerson`: someone who had joined by invite is in again, and anyone else may join by
   * one again. False when `userId` wasn't removed.
   */
  readonly restorePerson: (userId: string) => Promise<boolean>
  /** The agents `userId` connected that can still act, most recently used first. */
  readonly clientGrants: (userId: string) => Promise<ReadonlyArray<ClientGrant>>
  /** Revoke `userId`'s client grant `id`, if it isn't already. False when they have none by that ID. */
  readonly revokeClientGrant: (userId: string, id: string) => Promise<boolean>
  /**
   * Delete client grants, revoked or not, unused for so long that their credentials have lapsed,
   * keeping those a kept workflow revision names.
   */
  readonly pruneClientGrants: () => Promise<void>
  /**
   * Record the totals of the UTC day that ended last before `now`, with central's own count of
   * waitlist entries, null where it keeps none. Nothing when that day is recorded already, or ended
   * over two hours ago: its active people can't be counted right anymore, so it stays a gap.
   */
  readonly recordUsage: (now: Date, waitlistEntries: number | null) => Promise<void>
  /** The totals as of `now`, of today so far where they count a day. */
  readonly usageNow: (now: Date) => Promise<UsageTotals>
  /** The newest `limit` recorded days, oldest first. A day nobody recorded is missing. */
  readonly usageDays: (limit: number) => Promise<ReadonlyArray<UsageDay>>
  /**
   * The bots `userId` may see in the dashboard, in ID order, each with their role: those they
   * linked with the token it still has stored, and those Discord named them owner or team member
   * of when their team was last read, at `teamSince` or later. A team not read since grants nothing,
   * and without `teamSince`, as from a central that knows no roles, no team grants anything.
   */
  readonly linkedBots: (userId: string, teamSince?: number) => Promise<ReadonlyArray<LinkedBot>>
  /**
   * The bots, in ID order, that Discord named `userId` as managing when their team was last read,
   * however long ago: enough to offer them one, never to let them act as it. A token link counts for
   * nothing here, and nor does the Read-only role.
   */
  readonly managedBots: (userId: string) => Promise<ReadonlyArray<string>>
  /**
   * Up to `limit` bots whose team to read from Discord: first those naming `userId` whose team was
   * read before `before`, then hosted bots whose team nobody tried to read, then any other read
   * before `before`, each in the order last read or tried.
   */
  readonly teamsToCheck: (
    userId: string,
    before: number,
    limit: number,
  ) => Promise<ReadonlyArray<string>>
  /** Replace who Discord names as managing bot `botId`, as read at `checkedAt`. */
  readonly setBotTeam: (
    botId: string,
    members: ReadonlyArray<TeamMember>,
    checkedAt: number,
  ) => Promise<void>
  /**
   * Record that reading bot `botId`'s team is being tried at `triedAt`, before it's known to work.
   * Nothing is recorded for a bot storage doesn't know.
   */
  readonly tryBotTeam: (botId: string, triedAt: number) => Promise<void>
  /** When bot `botId`'s team was last read from Discord: 0 if only tried, undefined if never. */
  readonly botTeamCheckedAt: (botId: string) => Promise<number | undefined>
  /**
   * Bring an offline, unrefused bot online until `online.until`, with no sessions to resume, if
   * its token is still `sealedToken`, and with `onlyHeld`, if it is still held. Resolves whether it
   * changed.
   */
  readonly setBotOnline: (
    botId: string,
    sealedToken: string,
    online: BotOnline,
    onlyHeld?: boolean,
  ) => Promise<boolean>
  /**
   * Give an online bot that runs `from` shards the shard count and Gateway URL of `to`, if its
   * token is still `sealedToken`. It stays online, and bot hosts resume no session of the old
   * count. Resolves whether it changed.
   */
  readonly reshardBot: (
    botId: string,
    sealedToken: string,
    from: number,
    to: Omit<BotOnline, 'until'>,
  ) => Promise<boolean>
  /** Extend an online bot's time online. Resolves `false` when the bot is offline. */
  readonly keepBotOnline: (botId: string, until: number) => Promise<boolean>
  /**
   * Keep a bot online without agent calls, as someone asked, until `releaseBot`. A bot host is
   * asked to bring it online on its stored token if it's offline, unless Discord refused that.
   */
  readonly holdBot: (botId: string, by: TokenBringer) => Promise<void>
  /**
   * Stop keeping a bot online, as someone asked, so `setBotOffline` with `idleAt` may take it
   * offline. Resolves `false`, changing nothing, when it has enabled workflows, or is offline and
   * wasn't kept online.
   */
  readonly releaseBot: (botId: string, by: TokenBringer) => Promise<boolean>
  /** Set an online bot's presence, as JSON. Resolves `false` when the bot is offline. */
  readonly setBotPresence: (botId: string, presence: string) => Promise<boolean>
  /**
   * Take a bot offline and end its sessions. With `idleAt`, only if it has no enabled workflows,
   * nobody keeps it online, and its time online ended by then; with `rejectedCode`, it stays
   * offline until its token is stored again; with `sealedToken`, only if that is still its token;
   * with `ranAs`, only while it is online with the shard count and workflow intents given there.
   * Resolves whether it changed.
   */
  readonly setBotOffline: (
    botId: string,
    options?: {
      readonly idleAt?: number
      readonly rejectedCode?: number
      readonly sealedToken?: string
      readonly ranAs?: BotRanAs
    },
  ) => Promise<boolean>
  /** Every online bot with its sealed token and stored sessions. */
  readonly loadOnlineBots: () => Promise<ReadonlyArray<OnlineBot>>
  /** Insert or replace a shard's sealed Gateway session, unless `fence` no longer holds. */
  readonly storeSealedSession: (
    botId: string,
    shardId: number,
    sealedSession: string,
    fence: Fence,
  ) => Promise<void>
  /** Delete a shard's session, unless `fence` no longer holds. */
  readonly deleteSession: (botId: string, shardId: number, fence: Fence) => Promise<void>
  /**
   * Claim a lease for `ttlMs` unless another holder's lease on it is live. A holder's own live
   * lease is extended, keeping its hold when `hold` names it; otherwise the claim is a new hold.
   * Resolves the lease as it stands afterwards.
   */
  readonly claimLease: (
    name: string,
    holder: string,
    now: number,
    ttlMs: number,
    hold?: string,
  ) => Promise<Lease>
  /**
   * Everything a bot host's pass reads, in one request: hosts make one every few seconds, busy or
   * not. Extends the live holds among `renewals`, and reads the live leases that start with any of
   * `prefixes`, and the online bots.
   */
  readonly checkIn: (
    renewals: ReadonlyArray<Renewal>,
    now: number,
    ttlMs: number,
    prefixes: ReadonlyArray<string>,
  ) => Promise<CheckIn>
  /** Extend the live holds among `renewals`, resolving their lease names. */
  readonly renewLeases: (
    renewals: ReadonlyArray<Renewal>,
    now: number,
    ttlMs: number,
  ) => Promise<ReadonlyArray<string>>
  /** Release a lease, if `fence`'s hold still has it. */
  readonly releaseLease: (fence: Fence) => Promise<void>
  /** Release every lease `holder` has. */
  readonly releaseLeases: (holder: string) => Promise<void>
  /** The names of live leases that start with `prefix`. */
  readonly liveLeases: (prefix: string, now: number) => Promise<ReadonlyArray<string>>
  /**
   * Store the workflow's next revision, creating the workflow on its first. Revisions older than
   * the newest `REVISIONS_KEPT` are deleted with their bundles, except the enabled one.
   */
  readonly publishWorkflow: (input: PublishWorkflow) => Promise<WorkflowRevision>
  readonly listWorkflows: (botId: string) => Promise<ReadonlyArray<WorkflowSummary>>
  /** A workflow's kept revisions, newest first, without their source or bundle. */
  readonly listWorkflowRevisions: (
    botId: string,
    name: string,
  ) => Promise<ReadonlyArray<RevisionSummary>>
  /** A revision with its source but not its bundle, which only runs need. */
  readonly loadRevisionSource: (
    botId: string,
    name: string,
    revision: number,
  ) => Promise<(Omit<WorkflowRevision, 'bundle'> & RevisionSummary) | undefined>
  /** A revision, or the latest when `revision` is omitted. */
  readonly loadWorkflowRevision: (
    botId: string,
    name: string,
    revision?: number,
  ) => Promise<WorkflowRevision | undefined>
  /** The Activity files revision `revision` of workflow `workflowId` carries; none when it has none. */
  readonly loadActivityFiles: (
    workflowId: string,
    revision: number,
  ) => Promise<ReadonlyArray<ActivityFile>>
  /**
   * Run `revision`, or nothing when null, with its schedules owing every tick after `at`, the
   * time of the change. False when the workflow or revision does not exist, or, with `workflowId`,
   * when the name is another workflow's by now, as after a delete and a republish. The revision
   * that ran until now is deleted when it is older than the newest `REVISIONS_KEPT`. Any workflow
   * change lets a bot whose intents Discord refused try again, and asks a bot host to bring an
   * offline bot it leaves held online. With `commit`, false too when its repository may not enable
   * the workflow by itself (`mayEnable`), and always when another enabled workflow of the bot declares
   * one of the revision's commands.
   */
  readonly setEnabledRevision: (
    botId: string,
    name: string,
    revision: number | null,
    actorId: string,
    at: Date,
    via?: ChangeSource,
    workflowId?: string,
    commit?: string,
  ) => Promise<boolean>
  /**
   * Note that `actorId` now runs an enabled workflow on their own computer, which the bot's changes
   * record, or with null that nobody does. False when the bot runs no such workflow.
   */
  readonly setDeveloped: (botId: string, name: string, actorId: string | null) => Promise<boolean>
  /**
   * Whether `repository` may enable workflow `workflowId` without a person: the revision enabled now
   * is its own, or none is and nobody else has published to the workflow or disabled it.
   */
  readonly mayEnable: (workflowId: string, repository: string) => Promise<boolean>
  /** Delete a workflow and its revisions. False when it does not exist. */
  readonly deleteWorkflow: (
    botId: string,
    name: string,
    actorId: string,
    via?: ChangeSource,
  ) => Promise<boolean>
  /**
   * The enabled revision of every workflow, for one bot or for all of them, without sources or
   * bundles: together they can outgrow D1's result limit and the Worker's memory, so read each
   * with `loadWorkflowRevision`.
   */
  readonly enabledRevisions: (botId?: string) => Promise<ReadonlyArray<EnabledRevision>>
  /** A bot's most recent changes, newest first, deleted workflows' included. */
  readonly changeLog: (botId: string, limit: number) => Promise<ReadonlyArray<ChangeLogEntry>>
  /**
   * Record a change made outside the workflow writes above, which record their own: to a secret,
   * a stored value, a schedule, the bot's database, or its token.
   */
  readonly recordChange: (
    botId: string,
    change: Omit<ChangeLogEntry, 'revision' | 'via' | 'commit' | 'at'> & {
      readonly via: ChangeSource
    },
  ) => Promise<void>
  /**
   * Trust `repository`, sealed as `seal`, as entry `id`. An entry of that ID is replaced and keeps its
   * pinned IDs. False when the bot trusts `REPOSITORIES_KEPT` others already.
   */
  readonly trustRepository: (
    botId: string,
    entry: { readonly id: string; readonly repository: string; readonly seal: string },
  ) => Promise<boolean>
  /** The repositories a bot trusts, oldest first, or only its entries for `repository`. */
  readonly trustedRepositories: (
    botId: string,
    repository?: string,
  ) => Promise<ReadonlyArray<StoredRepository>>
  /** False when the bot trusts no such repository. */
  readonly untrustRepository: (botId: string, id: string) => Promise<boolean>
  /**
   * Take the token of a deploy from trusted repository `id`, whose first one pins the repository's
   * numeric IDs. `spent` when the token was used before or has expired, and `untrusted` when the IDs
   * aren't the pinned ones or the repository was removed.
   */
  readonly useTrustedRepository: (
    botId: string,
    id: string,
    token: RepositoryToken,
  ) => Promise<'used' | 'spent' | 'untrusted'>
  /**
   * Replace trusted repository `id`'s seal `from` with `to`, which seals the same anew. Does nothing
   * once it has another.
   */
  readonly resealRepository: (id: string, from: string, to: string) => Promise<void>
  /** Every bot's enabled revisions with schedules. */
  readonly scheduledWorkflows: () => Promise<ReadonlyArray<ScheduledWorkflow>>
  /**
   * Move a scheduled workflow's cursor from `from` to `to`. False, changing nothing, when its
   * cursor is no longer `from` or another revision runs: someone else fired those ticks.
   */
  readonly advanceScheduleCursor: (
    workflow: Pick<ScheduledWorkflow, 'workflowId' | 'revision'>,
    from: Date,
    to: Date,
  ) => Promise<boolean>
  /**
   * Take or renew the lock that lets one process fire a bot's schedules. True while this
   * connection holds it, until `unlockSchedules` or `close` releases it, or 90 seconds pass
   * without another call. Lock one bot at a time.
   */
  readonly lockSchedules: (botId: string) => Promise<boolean>
  readonly unlockSchedules: (botId: string) => Promise<void>
  /**
   * Store work a workflow scheduled, unless its bot already has `maxPending` pending. Resolves
   * the schedule's ID, or undefined at the limit. Rejects once the workflow no longer exists.
   */
  readonly addSchedule: (
    schedule: Omit<WorkflowSchedule, 'id'>,
    maxPending: number,
  ) => Promise<string | undefined>
  /** Cancel one of the workflow's schedules. False when it has none pending by that ID. */
  readonly cancelSchedule: (workflowId: string, id: string) => Promise<boolean>
  /**
   * Cancel one of the workflow's schedules, as `cancelSchedule` does, resolving the handler it
   * would have called, or undefined when it has none pending by that ID.
   */
  readonly takeSchedule: (workflowId: string, id: string) => Promise<string | undefined>
  /** The bots with enabled workflows' schedules due by `now`. */
  readonly dueScheduleBots: (now: Date) => Promise<ReadonlyArray<string>>
  /**
   * Enabled workflows' schedules due by `now`, at most `limit`, of the bots among `botIds`, or of
   * every bot when it is omitted. Bots take turns, each with its soonest first, so they share the
   * limit evenly. A disabled workflow's wait until it is enabled again.
   */
  readonly dueSchedules: (
    now: Date,
    limit: number,
    botIds?: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<DueSchedule>>
  /**
   * Take a due schedule to fire: delete a one-off, or move a repeating one to `next`. False,
   * changing nothing, when it is no longer due at `dueAt` or its workflow no longer runs
   * `revision`: someone else took it, it was cancelled, or its workflow was disabled or changed.
   */
  readonly claimSchedule: (
    schedule: Pick<DueSchedule, 'id' | 'dueAt' | 'revision'>,
    next: Date | null,
  ) => Promise<boolean>
  /**
   * How many schedules a bot's workflows have pending, and the soonest `limit` of them; with
   * `name`, only that workflow's.
   */
  readonly pendingSchedules: (
    botId: string,
    limit: number,
    name?: string,
  ) => Promise<{ readonly total: number; readonly soonest: ReadonlyArray<PendingSchedule> }>
  /** The ID of bot `botId`'s workflow `name`, if it has one. */
  readonly workflowIdOf: (botId: string, name: string) => Promise<string | undefined>
  /**
   * A workflow's stored keys and values, as JSON text, in key order: `limit` of them after `after`,
   * or from the first, and whether more follow.
   */
  readonly listWorkflowValues: (
    botId: string,
    name: string,
    after: string | null,
    limit: number,
  ) => Promise<{
    readonly values: ReadonlyArray<{ readonly key: string; readonly value: string }>
    readonly more: boolean
  }>
  /** Each enabled workflow of the bot whose running revision declares commands, by name. */
  readonly declaredCommands: (botId: string) => Promise<ReadonlyArray<WorkflowCommands>>
  /** What the bot's workflows registered with Discord and didn't remove since. */
  readonly registeredCommands: (botId: string) => Promise<ReadonlyArray<RegisteredCommand>>
  /**
   * Note what is known of a command, in place of any other of its name or ID. Before Discord is asked
   * to make, change, or remove it, note it with a null `command`, and again once Discord answered.
   */
  readonly storeRegisteredCommand: (botId: string, registered: RegisteredCommand) => Promise<void>
  /** Forget a command, once Discord has none that a workflow registered. */
  readonly deleteRegisteredCommand: (botId: string, command: CommandName) => Promise<void>
  /** Each enabled workflow of the bot whose running revision declares features, by name. */
  readonly declaredSettings: (botId: string) => Promise<ReadonlyArray<DeclaredSettings>>
  /**
   * The bots `declaredSettings` finds features for that are in any of `servers`, asked of the bot
   * hosts, which keep each bot's servers in memory: none are stored. Leaves out bots Discord
   * refused, whose workflows can't run.
   */
  readonly botsWithSettingsIn: (servers: ReadonlyArray<string>) => Promise<BotsInServers>
  /** A workflow's stored value for `key`, as JSON text. */
  readonly loadWorkflowValue: (workflowId: string, key: string) => Promise<string | undefined>
  /**
   * Store `value`, JSON text, under `key`, unless the workflow's keys and values would then take
   * more than `limitBytes`. Writes to one workflow take turns, so concurrent ones cannot overshoot.
   * `bytes` is what the workflow's state takes with the value stored, or would have taken.
   */
  readonly storeWorkflowValue: (
    workflowId: string,
    key: string,
    value: string,
    limitBytes: number,
  ) => Promise<{ readonly stored: boolean; readonly bytes: number }>
  /** Delete a workflow's value. False when it had none under `key`. */
  readonly deleteWorkflowValue: (workflowId: string, key: string) => Promise<boolean>
  /** Record a run, then delete all but its workflow's newest `keep`. */
  readonly recordWorkflowRun: (run: WorkflowRun, keep: number) => Promise<void>
  /** A bot's most recent workflow runs, newest first. */
  readonly workflowRuns: (
    botId: string,
    query: WorkflowRunQuery,
  ) => Promise<ReadonlyArray<RecordedWorkflowRun>>
  /** Delete runs that finished before `before`. Resolves to how many were deleted. */
  readonly pruneWorkflowRuns: (before: Date) => Promise<number>
  /** Insert or replace a bot's workflow secret, as a token vault envelope. */
  readonly storeSealedSecret: (botId: string, name: string, sealedValue: string) => Promise<void>
  /** False when the bot has no secret by that name. */
  readonly deleteSecret: (botId: string, name: string) => Promise<boolean>
  /** A bot's workflow secrets, by name. */
  readonly listSecrets: (botId: string) => Promise<ReadonlyArray<SecretSummary>>
  /**
   * Replace secret `name`'s envelope `from` with `to`, which seals the same value anew, if `from`
   * is still stored. Unlike `storeSealedSecret`, it keeps when the secret was set.
   */
  readonly resealSecret: (botId: string, name: string, from: string, to: string) => Promise<void>
  /**
   * Store the seal of a revision that has the seal `from`, or none when null: as it's published, and
   * when its key is changed. False, changing nothing, when it has another or is gone.
   */
  readonly sealRevision: (
    workflowId: string,
    revision: number,
    from: string | null,
    to: string,
  ) => Promise<boolean>
  readonly unsealedRevisions: () => Promise<ReadonlyArray<UnsealedRevision>>
  /** Every stored token, secret, and revision's or repository's seal that starts with `prefix`. */
  readonly envelopesSealedAs: (prefix: string) => Promise<SealedEnvelopes>
  /** The envelopes of the secrets among `names` that the bot has set. */
  readonly loadSealedSecrets: (
    botId: string,
    names: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<SealedSecret>>
  /** The ID of the bot's D1 database on Cloudflare, or undefined before one was created. */
  readonly botDatabase: (botId: string) => Promise<string | undefined>
  /**
   * Record `databaseId` as the bot's D1 database, unless it already has one. Resolves the ID it
   * has afterwards, so of two concurrent creations both callers use the one recorded first.
   */
  readonly recordBotDatabase: (botId: string, databaseId: string) => Promise<string>
  /**
   * Opt a person out of voice relay, or back in, in `scope`. Repeating either changes nothing.
   * `optOutId` is the interaction that opted them out, and opting back in undoes only that one.
   * Resolves whether the person is now as asked: false when another opt-out in `scope` holds.
   */
  readonly setVoiceOptOut: (
    scope: VoiceOptOutScope,
    userId: string,
    optedOut: boolean,
    optOutId: string,
  ) => Promise<boolean>
  /** Whether a person opted out of relay by this bot in this server, or by every bot. */
  readonly voiceOptedOut: (botId: string, guildId: string, userId: string) => Promise<boolean>
  /**
   * Hear every voice opt-out and bot change any process sharing this storage makes, this one
   * included, once it commits. Resolves to a function that stops listening.
   */
  readonly watch: (watcher: StorageWatcher) => Promise<() => Promise<void>>
  readonly close: () => Promise<void>
}

export interface BotOnline {
  readonly shardCount: number
  readonly gatewayUrl: string
  readonly until: number
}

/** What an online bot ran with, as a shard Discord closed saw it. Each given part must still hold. */
export interface BotRanAs {
  /** Sent only by bot hosts from before `reshardBot`, which can still run during a deploy. */
  readonly shardCount?: number
  /** Its enabled workflows' intents. */
  readonly intents?: number
}

/** How every host runs a bot's shards while it is online. */
export interface BotGateway {
  /** The Gateway intents its shards identify with: every enabled workflow's, as a bitfield. */
  readonly intents: number
  /** It has enabled workflows, or someone keeps it online, so it needs no agent calls to stay so. */
  readonly held: boolean
  /** Its presence as JSON, or null for plain online. */
  readonly presence: string | null
}

export interface StoredBot extends BotGateway {
  readonly sealedToken: string
  readonly online: BotOnline | undefined
  /** The close code Discord refused the token with, or null. */
  readonly rejectedCode: number | null
  /** Its token's mark, or null for a token stored before tokens had marks. */
  readonly tokenMark: string | null
}

/** A bot as its dashboard lists it. */
export interface LinkedBot {
  readonly botId: string
  /**
   * Textile is running its shards, until its time online ends. They may still be connecting or
   * reconnecting: this is what Textile keeps running, not what Discord sees connected.
   */
  readonly running: boolean
  /**
   * What each shard's bot host last saw, by shard ID, for as many shards as the bot runs. Null for
   * a shard no host runs, or whose host hasn't said yet.
   */
  readonly shards: ReadonlyArray<ShardState | null>
  /** Someone keeps it online from the dashboard. */
  readonly kept: boolean
  /** The close code Discord refused its token with, or null. */
  readonly rejectedCode: number | null
  /** What the person may do with it: the strongest of their roles. */
  readonly role: BotRole
}

/** What someone may do with a bot from the dashboard: change it, or only look. */
export type BotRole = 'manage' | 'view'

/** Someone Discord names as managing a bot: its application's owner, or a member of its team. */
export interface TeamMember {
  readonly userId: string
  readonly role: BotRole
}

export interface OnlineBot extends BotOnline, BotGateway {
  readonly botId: string
  readonly sealedToken: string
  readonly sessions: ReadonlyArray<{ readonly shardId: number; readonly sealedSession: string }>
}

export interface CheckIn {
  /** The names of the leases extended. */
  readonly renewed: ReadonlyArray<string>
  /** The names of the live leases asked for. */
  readonly live: ReadonlyArray<string>
  /**
   * The online bots, without their sessions, and whether requests wait for `takeBotRequests`. When
   * they couldn't be read, why: the leases above are extended all the same.
   */
  readonly bots:
    | {
        readonly online: ReadonlyArray<Omit<OnlineBot, 'sessions'>>
        readonly requested: boolean
      }
    | { readonly failed: string }
}

export interface Lease {
  readonly holder: string
  /** This hold of the lease: the same while its holder extends it, new each time it is taken. */
  readonly hold: string
  readonly expiresAt: number
}

/** A write lands only while the lease named `lease` is still held by the hold `hold`. */
export interface Fence {
  readonly lease: string
  readonly hold: string
  /**
   * For a write ending a session made under an earlier hold of the same holder: that hold. It
   * lands only over the session it ends, not over one another holder saved since.
   */
  readonly madeUnder?: string
}

/** A hold of a lease to extend. */
export interface Renewal extends Pick<Fence, 'lease' | 'hold'> {
  /** For a shard's lease, what its host sees now. It replaces the last, and ends with the hold. */
  readonly state?: ShardState | undefined
}

/** Where the storage Worker is, and the secret it lets bot hosts in with. */
export interface StorageConnection {
  readonly url: string
  readonly secret: string
  /** The Cloudflare Access service token in front of the Worker, when one guards it. */
  readonly access?: { readonly clientId: string; readonly clientSecret: string }
  /**
   * How requests reach it: the global `fetch` by default, or a Worker's service binding to it,
   * which stays inside Cloudflare, so `url` then only names the paths.
   */
  readonly fetch?: (request: Request) => Promise<Response>
}

const REQUEST_TIMEOUT_MS = 30_000
/** How long a schedule lock lasts unrenewed. The scheduler renews it every minute. */
const SCHEDULE_LOCK_TTL_MS = 90_000
/** How long a lost feed waits before listening again. */
const RELISTEN_MS = 1_000
/** How often the feed proves its connection is alive; a dead one is noticed within twice this. */
const LISTEN_HEARTBEAT_MS = 15_000

type Remote = Omit<Storage, 'lockSchedules' | 'unlockSchedules' | 'watch' | 'close'>

/** Every operation the Worker runs. */
const REMOTE = {
  storeSealedToken: true,
  useBot: true,
  takeBotRequests: true,
  finishBotRequest: true,
  markToken: true,
  resealToken: true,
  loadBot: true,
  linkBot: true,
  linkedBots: true,
  managedBots: true,
  createClientGrant: true,
  grantedBots: true,
  useGrantedBot: true,
  useClientGrant: true,
  setAllowedUsers: true,
  isAllowedUser: true,
  isInvited: true,
  inviteState: true,
  useInvite: true,
  ownInvite: true,
  replaceInvite: true,
  makeInviteLink: true,
  stopInviteLink: true,
  inviteLinks: true,
  invitedPeople: true,
  removePerson: true,
  restorePerson: true,
  clientGrants: true,
  revokeClientGrant: true,
  pruneClientGrants: true,
  recordUsage: true,
  usageNow: true,
  usageDays: true,
  setBotTeam: true,
  tryBotTeam: true,
  botTeamCheckedAt: true,
  teamsToCheck: true,
  setBotOnline: true,
  reshardBot: true,
  keepBotOnline: true,
  holdBot: true,
  releaseBot: true,
  setBotPresence: true,
  setBotOffline: true,
  loadOnlineBots: true,
  storeSealedSession: true,
  deleteSession: true,
  claimLease: true,
  checkIn: true,
  renewLeases: true,
  releaseLease: true,
  releaseLeases: true,
  liveLeases: true,
  publishWorkflow: true,
  listWorkflows: true,
  loadWorkflowRevision: true,
  listWorkflowRevisions: true,
  loadRevisionSource: true,
  loadActivityFiles: true,
  setEnabledRevision: true,
  setDeveloped: true,
  mayEnable: true,
  deleteWorkflow: true,
  enabledRevisions: true,
  changeLog: true,
  recordChange: true,
  trustRepository: true,
  trustedRepositories: true,
  untrustRepository: true,
  useTrustedRepository: true,
  resealRepository: true,
  scheduledWorkflows: true,
  advanceScheduleCursor: true,
  addSchedule: true,
  cancelSchedule: true,
  takeSchedule: true,
  dueScheduleBots: true,
  dueSchedules: true,
  claimSchedule: true,
  pendingSchedules: true,
  workflowIdOf: true,
  listWorkflowValues: true,
  declaredCommands: true,
  registeredCommands: true,
  storeRegisteredCommand: true,
  deleteRegisteredCommand: true,
  declaredSettings: true,
  botsWithSettingsIn: true,
  loadWorkflowValue: true,
  storeWorkflowValue: true,
  deleteWorkflowValue: true,
  recordWorkflowRun: true,
  workflowRuns: true,
  pruneWorkflowRuns: true,
  storeSealedSecret: true,
  deleteSecret: true,
  listSecrets: true,
  resealSecret: true,
  sealRevision: true,
  unsealedRevisions: true,
  envelopesSealedAs: true,
  loadSealedSecrets: true,
  botDatabase: true,
  recordBotDatabase: true,
  setVoiceOptOut: true,
  voiceOptedOut: true,
} satisfies Record<keyof Remote, true>

const declaring = <R extends EnabledRevision>(revision: R): R => ({
  ...revision,
  // `enabledRevisions` lists none, and takes them as they come.
  ...('source' in revision && { commands: (revision as Partial<WorkflowRevision>).commands ?? [] }),
  // One published before agents took a grant holds none.
  grants: { ...revision.grants, agents: revision.grants.agents ?? [] },
  secrets: revision.secrets ?? [],
  database: revision.database ?? false,
  activity: revision.activity ?? false,
  seal: revision.seal ?? null,
  commit: revision.commit ?? null,
})

const rootMessage = (error: unknown): string =>
  error instanceof Error && error.cause !== undefined ? rootMessage(error.cause) : String(error)

/** The Worker's error message from a failed answer, when it gave one. */
const errorIn = (text: string) => {
  try {
    return (JSON.parse(text) as { error?: string }).error ?? text
  } catch {
    return text
  }
}

/**
 * Connect to the storage Worker (src/worker), failing unless it lets this process in. Each call
 * is one HTTPS request; voice opt-out and bot changes arrive on a WebSocket of their own.
 */
export const connectStorage = async ({
  url,
  secret,
  access,
  fetch: send = (request) => fetch(request),
}: StorageConnection): Promise<Storage> => {
  const headers = {
    Authorization: `Bearer ${secret}`,
    ...(access && {
      'CF-Access-Client-Id': access.clientId,
      'CF-Access-Client-Secret': access.clientSecret,
    }),
  }
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await send(
      new Request(new URL(path, url), {
        ...init,
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    )
    const text = await response.text()
    if (!response.ok) throw new Error(`${response.status} ${errorIn(text)}`)
    return text
  }
  try {
    await request('/')
  } catch (cause) {
    throw new Error(`Could not reach the storage Worker at ${url}: ${rootMessage(cause)}`, {
      cause,
    })
  }

  const rpc =
    (method: string) =>
    async (...args: ReadonlyArray<unknown>) => {
      try {
        const text = await request(RPC_PATH, { method: 'POST', body: encode({ method, args }) })
        return (decode(text) as { result?: unknown }).result
      } catch (cause) {
        throw new Error(`Storage ${method} failed: ${rootMessage(cause)}`, { cause })
      }
    }
  const remote = Object.fromEntries(
    Object.keys(REMOTE).map((method) => [method, rpc(method)]),
  ) as unknown as Remote

  // Schedule locks are leases this connection holds, so a host that dies frees its bots' schedules.
  const holder = randomUUID()
  const scheduleHolds = new Map<string, string>()
  const scheduleLease = (botId: string) => `schedules:${botId}`

  const listenUrl = new URL(FEED_PATH, url)
  listenUrl.protocol = listenUrl.protocol === 'https:' ? 'wss:' : 'ws:'

  return {
    ...remote,
    // A storage Worker from before secret, database, and Activity declarations leaves them out,
    // so a bot host that rolls out first reads its revisions as declaring none of them.
    publishWorkflow: async (input) => declaring(await remote.publishWorkflow(input)),
    loadWorkflowRevision: async (...args) => {
      const revision = await remote.loadWorkflowRevision(...args)
      return revision && declaring(revision)
    },
    enabledRevisions: async (botId) => (await remote.enabledRevisions(botId)).map(declaring),
    lockSchedules: async (botId) => {
      const lease = await remote.claimLease(
        scheduleLease(botId),
        holder,
        Date.now(),
        SCHEDULE_LOCK_TTL_MS,
        scheduleHolds.get(botId),
      )
      if (lease.holder === holder) scheduleHolds.set(botId, lease.hold)
      else scheduleHolds.delete(botId)
      return lease.holder === holder
    },
    unlockSchedules: async (botId) => {
      const hold = scheduleHolds.get(botId)
      if (hold === undefined) return
      scheduleHolds.delete(botId)
      await remote.releaseLease({ lease: scheduleLease(botId), hold })
    },
    watch: async ({ optOutChanged, botChanged, live, lost, serversAmong }) => {
      const feedUrl = new URL(listenUrl)
      if (serversAmong !== undefined) feedUrl.searchParams.set(ANSWERS_PARAM, '')
      let stopped = false
      let current: WebSocket | undefined
      let retry: ReturnType<typeof setTimeout> | undefined
      const open = () => {
        if (stopped) return
        // Node's WebSocket (undici) takes headers beside the standard protocols.
        const socket = new WebSocket(feedUrl, { headers } as unknown as string[])
        current = socket
        let ended = false
        let answered = true
        let heartbeat: ReturnType<typeof setInterval> | undefined
        const reopen = (error: Error) => {
          clearInterval(heartbeat)
          if (ended || stopped) return
          ended = true
          lost(error)
          socket.close()
          retry = setTimeout(open, RELISTEN_MS)
        }
        socket.addEventListener('open', () => {
          if (ended || stopped) return
          // A connection dropped without a FIN or RST reports nothing, so ask it something.
          heartbeat = setInterval(() => {
            if (!answered) return reopen(new Error('The storage feed stopped hearing back.'))
            answered = false
            socket.send('ping')
          }, LISTEN_HEARTBEAT_MS)
          live()
        })
        socket.addEventListener('message', ({ data }) => {
          if (data === 'pong') {
            answered = true
            return
          }
          const heard = JSON.parse(String(data)) as VoiceOptOutChange | BotChange | ServersQuestion
          if ('question' in heard) {
            const { question, servers } = heard
            const shards = serversAmong?.(servers) ?? {}
            socket.send(JSON.stringify({ question, shards } satisfies ServersAnswer))
          } else if ('bot' in heard) botChanged(heard)
          else optOutChanged(heard)
        })
        socket.addEventListener('error', () =>
          reopen(new Error("The storage feed's connection to the storage Worker failed.")),
        )
        socket.addEventListener('close', () =>
          reopen(new Error("The storage feed's connection to the storage Worker closed.")),
        )
      }
      open()
      return async () => {
        stopped = true
        clearTimeout(retry)
        current?.close()
      }
    },
    close: async () => {
      if (scheduleHolds.size === 0) return
      scheduleHolds.clear()
      await remote.releaseLeases(holder)
    },
  }
}
