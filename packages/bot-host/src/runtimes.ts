import {
  type BotRanAs,
  type BotRequest,
  type ShardServers,
  type Storage,
  shardLease,
  shardOfGuild,
  type VoiceOptOutChange,
} from '@textile/storage'
import { shardOwner } from './assign.ts'
import { createGatewayCache, type GatewayCache, type GatewaySlice } from './cache.ts'
import type { Clock } from './clock.ts'
import { createConsent } from './consent.ts'
import {
  createIdentifyGate,
  IDENTIFY_INTERVAL_MS,
  type IdentifyGate,
  type SessionStartLimit,
} from './identify.ts'
import { createLeases } from './leases.ts'
import { createServerList, type ShardServerList } from './servers.ts'
import { type Presence, type Shard, type ShardSession, startShard } from './shard.ts'
import {
  type Handoff,
  type KnownBot,
  type OnlineVaultBot,
  type TokenVault,
  tokenMark,
} from './vault.ts'
import { type BotVoice, createVoice, JOIN_TIMEOUT_MS, type Voice } from './voice.ts'

export const IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000
export const DISCORD_API_URL = 'https://discord.com/api/v10'
/** How often each host renews its leases and catches up with the bots in storage. */
export const RECONCILE_MS = 5_000
const RETRY_MS = 60_000
/** A failed claim on an Identify turn tries again this soon. */
const TURN_RETRY_MS = 1_000
/**
 * Each Identify turn lasts this much past Discord's five seconds, covering the round trip that
 * claims it and clock skew between hosts.
 */
const TURN_MARGIN_MS = 1_000
const TURN_MS = IDENTIFY_INTERVAL_MS + TURN_MARGIN_MS
const UNAUTHORIZED = 401
/** An invalid shard, or a bot that outgrew its shard count. A fresh count fixes both. */
const RESHARD_CLOSE_CODES = new Set([4010, 4011])
/** Discord refused the intents: invalid (4013), or privileged and not allowed (4014). */
const INTENT_CLOSE_CODES = new Set([4013, 4014])
/** `GUILDS` and `GUILD_VOICE_STATES`: voice joins need the bot's own voice state updates. */
const VOICE_INTENTS = (1 << 0) | (1 << 7)
/** Every bot listens for its voice state, plus whatever its workflows need. */
const intentsOf = (bot: KnownBot) => VOICE_INTENTS | bot.intents
/**
 * How long a server's shard stays on the host whose voice asked for it without the bot joining
 * there: long enough for a join to move the shard and connect.
 */
const PIN_MS = 2 * JOIN_TIMEOUT_MS
const PIN_LEASE = 'pin:'
/** The most of a bot's servers Discord's REST API lists at once. */
const SERVERS_PER_PAGE = 200
/**
 * A server's shard a voice asked for, and when it last asked. The shard is unknown until this
 * host knows the bot's shard count.
 */
interface Pin {
  shardId: number | undefined
  at: number
}

/** How long a read of Discord's REST API may take before it counts as failed and is retried. */
const GATEWAY_BOT_TIMEOUT_MS = 15_000

const LIFECYCLE = 'lifecycle:'
const HOST_LEASE = 'host:'
const SHARD_LEASE = 'shard:'
const botOfShardLease = (name: string) => name.slice(SHARD_LEASE.length, name.lastIndexOf(':'))
const REST_LEASE = 'bot:'
const restLease = (botId: string) => `${REST_LEASE}${botId}`

export interface BotRuntimesOptions {
  readonly vault: TokenVault
  /** The database the vault seals into, which bot hosts also coordinate through. */
  readonly storage: Storage
  readonly clock: Clock
  /** Operator-facing lifecycle messages and failures. Never receives a token. */
  readonly log: (message: string) => void
  /**
   * This host's name among the bot hosts sharing the database, such as its URL. Shards spread
   * across the names of live hosts; processes sharing a name take turns.
   */
  readonly self: string
  /** How many bot hosts share each bot's shards, and so its daily Identify budget. */
  readonly hostCount?: number
  /**
   * Reaches Discord's REST API for each bot's Gateway URL, shard count, and Identify limits, its
   * voice notices, and the answers to their buttons.
   */
  readonly discordFetch?: typeof fetch
  /**
   * Hears every dispatch from every shard this host runs, replayed ones included, except clicks
   * on Textile's own voice notice buttons, with the slice of the bot's Gateway cache its
   * listeners need, read before it applied, and the dispatch's `id` (see `ShardOptions`).
   */
  readonly onDispatch?: (
    botId: string,
    event: string,
    data: unknown,
    slice: GatewaySlice | undefined,
    id: string | undefined,
  ) => void
  /**
   * Finishes the dispatches handed to `onDispatch`. Called as this host closes, once no shard here
   * receives more and before its leases go, since the next host resumes past every one of them.
   * This host serves its bots meanwhile, for as long as its leases last: about 10 seconds.
   */
  readonly drain?: () => Promise<void>
  /** Each bot's Gateway cache, which every dispatch updates. A 4 MiB one per bot by default. */
  readonly cache?: GatewayCache
  /**
   * How long this host's leases last without renewal, `LEASE_TTL_MS` unless a test jumping the
   * clock by hours keeps them from lapsing.
   */
  readonly leaseTtlMs?: number
  /**
   * Whether this host's list makes it the bot's REST owner. It keeps such a bot's REST lease while
   * the bot is online, so the bot's schedules run here. Every bot, by default.
   */
  readonly owns?: (botId: string) => boolean
  /**
   * Opens the tokens central hands over with each agent call it records in storage. With it, this
   * host takes those calls' requests and brings their bots online, as `use` would.
   */
  readonly handoff?: Pick<Handoff, 'open'>
  /**
   * Hears that which revisions of a bot's workflows run changed, wherever the change was made, as
   * storage pushes it; with no bot, that any may have, while the push was lost.
   */
  readonly onWorkflowsChanged?: (botId: string | undefined) => void
}

export interface BotRuntimes {
  /**
   * Record an agent call for a bot Discord has verified. The first call stores its token and
   * brings it online; each call keeps it online for another 24 hours. Resolves once recorded.
   * Failures are logged rather than thrown, so they never fail the agent's call.
   */
  readonly use: (botId: string, token: string) => Promise<void>
  /**
   * Claim the bot's REST traffic for this process. Resolves `false` while another process holds
   * it, so one bot never has two rate limiters.
   */
  readonly own: (botId: string) => Promise<boolean>
  /** Whether this process holds the bot's REST traffic now, and so may act for it unasked. */
  readonly serves: (botId: string) => boolean
  /**
   * Its enabled workflows changed: storage now holds `intents`, the union of theirs, or none.
   * Brings a held bot online from its stored token if it is offline; releasing it starts its
   * 24-hour idle timer over. Every host's shards of the bot take up the change. Failures are
   * logged rather than thrown.
   */
  readonly hold: (botId: string, intents: number | undefined) => Promise<void>
  /** Whether enabled workflows hold this bot, online or not, as `hold` or `follow` last heard. */
  readonly holds: (botId: string) => boolean
  /**
   * As `hold`, for a change storage already holds, such as one central made: records here whether
   * enabled workflows hold the bot, and writes nothing.
   */
  readonly follow: (botId: string, intents: number | undefined) => void
  /**
   * Set an online bot's presence on every shard, on every host. Rejects when the bot is offline.
   */
  readonly updatePresence: (botId: string, presence: Presence) => Promise<void>
  /** The token an online bot runs with, wherever its shards run, as of this host's last pass. */
  readonly tokenOf: (botId: string) => string | undefined
  /** The bot's token as storage has it now, online or not. */
  readonly storedToken: (botId: string) => Promise<string | undefined>
  /**
   * A bot's voice, run on this host; `undefined` once this host is closing. Joins wait for the
   * bot's shard for that server. While the bot is in a server's voice channel, or joining one,
   * that server's shard runs on this host.
   */
  readonly voice: (botId: string) => BotVoice | undefined
  /**
   * Disconnect every shard without ending its session and give up this host's leases, so other
   * hosts, or the next process, resume them. Resolves once every session write has settled and
   * opt-outs are no longer followed; a token or online-state write still waiting on Discord is
   * left to the next agent call.
   */
  readonly close: () => Promise<void>
}

/** Discord's answer to `GET /gateway/bot`. */
interface GatewayBotBody {
  readonly url: string
  /** The recommended shard count. */
  readonly shards: number
  readonly session_start_limit: {
    readonly total: number
    readonly remaining: number
    readonly reset_after: number
    readonly max_concurrency: number
  }
}

interface GatewayBot {
  readonly url: string
  readonly shards: number
  readonly limit: SessionStartLimit
}

/** A shard this host runs, under its lease. */
interface Running {
  readonly botId: string
  readonly shardId: number
  readonly token: string
  readonly shardCount: number
  readonly shard: Shard
  readonly servers: ShardServerList
  /** The intents and presence storage last gave the shard. */
  intents: number
  presence: string | null
  /** Its session has started, with READY or RESUMED, and not dropped since. */
  ready: boolean
  /**
   * Discord closed the shard for good with `rejectedCode`, and what of the bot's state it refused
   * (`ranAs`): a refused token is refused however the bot runs.
   */
  fatal?: { readonly rejectedCode: number; readonly ranAs: BotRanAs }
  /** Discord closed the shard over its shard count, so it stays closed until `reshard` ends it. */
  resharding?: true
}

const reason = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * Keeps bots online across every bot host sharing the database. Each host runs the shards that
 * rendezvous hashing assigns it among the live hosts, each under a lease, so a shard runs on one
 * host at a time and moves, resuming its stored session, when hosts join or leave. A bot's online
 * state lives in storage, so any host resumes its shards without asking Discord first. Hosts catch
 * up each time storage announces a bot changed, each time its feed reconnects, and every
 * `RECONCILE_MS` besides. Starts at once.
 */
export const createBotRuntimes = ({
  vault,
  storage,
  clock,
  log,
  self,
  hostCount = 1,
  discordFetch = fetch,
  onDispatch,
  cache = createGatewayCache(),
  leaseTtlMs,
  owns = () => true,
  handoff,
  onWorkflowsChanged,
  drain,
}: BotRuntimesOptions): BotRuntimes => {
  const hostLease = `${HOST_LEASE}${self}`
  /** Shards this host runs, by lease name. */
  const running = new Map<string, Running>()
  /**
   * Each bot's Identify gate on this host, for the token its shards run with. `cancel` stops asking
   * Discord for its limits; shards already waiting on the gate go on only if given `instead`.
   */
  const gates = new Map<
    string,
    {
      readonly token: string
      readonly gate: Promise<IdentifyGate>
      readonly cancel: (instead?: IdentifyGate) => void
    }
  >()
  /** Pending retries of bringing a bot online, by bot, and of `reshard`, by shard lease. */
  const onlineRetries = new Map<string, () => void>()
  /** Pending retries of `listServers`, by shard lease. */
  const listRetries = new Map<string, () => void>()
  /** The online bots as of the last pass, by bot. */
  let known = new Map<string, KnownBot>()
  /**
   * Bots' voices on this host, with the shards they need here: by server, the shard and when the
   * voice last asked for it.
   */
  const voices = new Map<string, { readonly voice: Voice; readonly pins: Map<string, Pin> }>()
  /** Bots `hold` last said enabled workflows hold, as this host's workflow host keeps them. */
  const holding = new Set<string>()
  let closed = false
  /** The one shutdown, which every `close` waits for. */
  let closing: Promise<void> | undefined

  const optOutChanged = ({ scope, userId, optedOut }: VoiceOptOutChange) => {
    if ('everywhere' in scope) {
      for (const { voice } of voices.values()) voice.optOutChanged(undefined, userId, optedOut)
    } else {
      voices.get(scope.botId)?.voice.optOutChanged(scope.guildId, userId, optedOut)
    }
  }
  // A click applies to this host's voices as soon as it is stored, whichever host's shard heard
  // it. Every bot host, this one included, hears it again from the storage Worker. While that feed isn't
  // listening, an opt-out made elsewhere would go unheard, so nobody is relayed until it is back
  // and everyone is checked. Bot changes missed meanwhile are read afresh once it is back.
  const consent = createConsent({
    storage,
    discordFetch,
    owns: (botId) => own(botId),
    apiUrl: DISCORD_API_URL,
    log,
    changed: optOutChanged,
  })
  /**
   * Which of `servers` the bot of each shard here is in, for storage. Says nothing of a shard whose
   * lease this host lost, or whose servers it doesn't know yet. One between connections still counts:
   * its next session replays what it missed.
   */
  const serversAmong = (servers: ReadonlyArray<string>): ShardServers =>
    Object.fromEntries(
      [...running]
        .filter(([name, run]) => run.servers.known() && leases.holds(name))
        .map(([name, { servers: list, shardId, shardCount }]) => [
          name,
          servers.filter((id) => shardOfGuild(id, shardCount) === shardId && list.has(id)),
        ]),
    )
  let feedLive = false
  /** The feed was live before, so bot changes may have gone unheard since. */
  let feedLost = false
  const recheckAll = () => {
    for (const { voice } of voices.values()) voice.recheck()
  }
  const watching = storage
    .watch({
      optOutChanged,
      serversAmong,
      botChanged: (change) => {
        void tick()
        if (change.workflows) onWorkflowsChanged?.(change.bot)
      },
      live: () => {
        feedLive = true
        recheckAll()
        // The first pass, at start, already read every bot.
        if (feedLost) {
          void tick()
          onWorkflowsChanged?.(undefined)
        }
      },
      lost: (error) => {
        log(
          `Lost the feed from the storage Worker; relaying nobody's voice until it is back: ${error.message}`,
        )
        feedLive = false
        feedLost = true
        recheckAll()
      },
    })
    .catch((cause) => {
      log(`Could not follow changes from other bot hosts: ${reason(cause)}`)
      return async () => {}
    })

  const leases = createLeases(
    storage,
    clock,
    (name) => {
      if (name.startsWith(REST_LEASE)) return dropVoice(name.slice(REST_LEASE.length))
      forgetRetry(name)
      const lost = running.get(name)
      if (lost === undefined) return
      running.delete(name)
      halt(lost)
      log(
        `Bot ${lost.botId}'s shard ${lost.shardId} stopped on this host: it could not renew its lease in time.`,
      )
    },
    leaseTtlMs,
    (name) => running.get(name)?.shard.state(),
  )

  /**
   * Stop a shard running here, ending it for good with `end`. Otherwise its session stays
   * resumable, unless this host's voice has a channel on it: resumed, that session would keep the
   * bot in a channel nothing relays, so it identifies afresh.
   */
  const halt = (run: Running, end = false) => {
    const voice = voices.get(run.botId)?.voice
    if (end) run.shard.stop()
    else run.shard.suspend(voice?.inChannel(run.shardId) ?? false)
    // Whichever host runs the shard next caches its guilds again.
    cache.dropShard(run.botId, run.shardId)
    // Its voice joins wait for the shard wherever it comes back.
    voice?.dropped(run.shardId)
  }

  /** Stop a bot's voice here, since another host may serve the bot now. */
  const dropVoice = (botId: string) => {
    const entry = voices.get(botId)
    if (entry === undefined) return
    entry.voice.close()
    // Shards that could not send their leave stop here, ending their sessions.
    for (const [name, run] of running) {
      if (run.botId !== botId || !entry.voice.inChannel(run.shardId)) continue
      running.delete(name)
      halt(run)
    }
    voices.delete(botId)
    log(`Bot ${botId}'s voice stopped on this host: it could not renew its REST lease in time.`)
  }

  /**
   * Storage writes, chained so they land in order: by bot, its sessions, so an ended session
   * never outlives the next one; and by `lifecycle`, its token and online state, so a replaced
   * token never overwrites its successor.
   */
  const writes = new Map<string, Promise<void>>()
  /**
   * Sessions waiting in their bot's write chain, by bot and shard, each with the hold of the
   * shard's lease it was made under. Only the newest is written.
   */
  const unsaved = new Map<
    string,
    { readonly session: ShardSession | undefined; readonly hold: string | undefined }
  >()
  /** Failed session writes waiting to retry, by bot and shard. A newer write replaces one. */
  const retries = new Map<
    string,
    {
      readonly botId: string
      readonly shardId: number
      readonly session: ShardSession | undefined
      readonly hold: string | undefined
      readonly cancel: () => void
    }
  >()
  const forgetRetry = (key: string) => {
    retries.get(key)?.cancel()
    retries.delete(key)
  }
  /** Give up a shard's lease, and the session write waiting to retry under it. */
  const giveUp = (name: string) => {
    forgetRetry(name)
    return leases.release(name)
  }
  /** Agent calls waiting in their bot's write chain, by bot. Only the newest token is recorded. */
  const unrecorded = new Map<string, string>()

  /** Run `task` after every write queued under `chain` before it. */
  const write = (chain: string, task: () => Promise<void>) => {
    const done = (writes.get(chain) ?? Promise.resolve()).then(task)
    writes.set(
      chain,
      done.catch(() => {}),
    )
    return done
  }
  /**
   * A bot's token and online-state writes: their own chain, since they wait on Discord, and a
   * shard handed over waits only for its sessions.
   */
  const lifecycle = (botId: string) => `${LIFECYCLE}${botId}`
  const isLifecycle = (chain: string) => chain.startsWith(LIFECYCLE)
  /** Session writes queued so far. A token or online-state write may wait on Discord. */
  const sessionWrites = () =>
    Promise.all([...writes].flatMap(([chain, done]) => (isLifecycle(chain) ? [] : [done])))

  // A crash loses the writes still queued or waiting to retry, so the next host finds an older
  // session or none. It may replay events twice or identify afresh. Writes land only while this
  // host holds the shard's lease, so a host that lost a shard never overwrites its new owner's;
  // and only within the hold they were made under, since once this host takes the shard back, a
  // session from before is older than the one its owner meanwhile saved.
  const saveSession = (
    botId: string,
    shardId: number,
    session: ShardSession | undefined,
    hold = leases.lastHold(shardLease(botId, shardId)),
  ) => {
    const key = shardLease(botId, shardId)
    forgetRetry(key)
    const queued = unsaved.has(key)
    unsaved.set(key, { session, hold })
    if (queued) return
    let latest: ShardSession | undefined
    let madeUnder: string | undefined
    /**
     * The hold the session may land under. A resumable session lands only under the hold it was
     * made under: a newer hold means the shard came back, and the session may be older than its
     * owner's since. Ending one never is, so it lands under whichever hold this host has now, but
     * only over the session it ends. Storage drops the write once that hold is gone.
     */
    const fenceHold = () =>
      latest !== undefined && latest.stale !== true
        ? madeUnder
        : (leases.lastHold(key) ?? madeUnder)
    write(botId, async () => {
      const next = unsaved.get(key)
      unsaved.delete(key)
      latest = next?.session
      madeUnder = next?.hold
      const hold = fenceHold()
      if (hold === undefined) return
      const fence = { lease: key, hold, ...(madeUnder !== undefined && { madeUnder }) }
      return latest === undefined
        ? vault.clearSession(botId, shardId, fence)
        : vault.storeSession(botId, shardId, latest, fence)
    }).catch((cause) => {
      log(`Saving bot ${botId}'s shard ${shardId} Gateway session failed: ${reason(cause)}`)
      // A newer session is already queued behind this one. Without the lease it can never land.
      const hold = fenceHold()
      if (unsaved.has(key) || !leases.holds(key) || hold !== leases.hold(key)) return
      // Retry until storage recovers, as made under the same hold. A lost store can leave an online
      // shard unresumable, since READY may be its last dispatch.
      const cancel = clock.schedule(() => saveSession(botId, shardId, latest, madeUnder), RETRY_MS)
      retries.set(key, { botId, shardId, session: latest, hold: madeUnder, cancel })
    })
  }

  /**
   * Wait for a bot's session writes, after one more try at any that failed, so whoever runs its
   * shards next starts from the newest sessions.
   */
  const flushSessions = async (botId: string) => {
    await writes.get(botId)
    for (const retry of retries.values()) {
      if (retry.botId === botId) saveSession(botId, retry.shardId, retry.session, retry.hold)
    }
    await writes.get(botId)
  }

  /** Discord's sharding advice for a bot, or `undefined` when it rejects the token. */
  const gatewayBot = async (token: string): Promise<GatewayBot | undefined> => {
    const response = await discordFetch(`${DISCORD_API_URL}/gateway/bot`, {
      headers: { authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(GATEWAY_BOT_TIMEOUT_MS),
    })
    if (response.status === UNAUTHORIZED) return undefined
    if (!response.ok) throw new Error(`Discord answered GET /gateway/bot with ${response.status}`)
    const { url, shards, session_start_limit: limit } = (await response.json()) as GatewayBotBody
    return {
      url,
      shards,
      limit: {
        total: limit.total,
        remaining: limit.remaining,
        resetAfter: limit.reset_after,
        maxConcurrency: limit.max_concurrency,
      },
    }
  }

  const reject = (botId: string, token: string) => {
    log(`Bot ${botId} is offline: Discord rejected its token. It stays offline until it changes.`)
    return vault.setOffline(botId, token, { rejectedCode: UNAUTHORIZED })
  }

  // Each host takes its share of the budget, so hosts together still leave half of it.
  const gateFor = (botId: string, limit: SessionStartLimit) =>
    createIdentifyGate(
      clock,
      {
        ...limit,
        total: Math.floor(limit.total / hostCount),
        remaining: Math.floor(limit.remaining / hostCount),
      },
      {
        ms: TURN_MS,
        claim: async (bucket) => {
          const asked = clock.now()
          const waitMs = await leases
            .take(`identify:${botId}:${bucket}`, TURN_MS)
            .catch((cause: unknown) => {
              log(`Bot ${botId} could not claim a turn to identify: ${reason(cause)}`)
              return TURN_RETRY_MS
            })
          if (waitMs > 0) return waitMs
          // The Identify goes out now, so a turn whose claim answered late is too short: skip it.
          return clock.now() - asked > TURN_MARGIN_MS ? TURN_MS : 0
        },
      },
    )

  /** The bot's Identify gate, once Discord says what its limits are. Asks only when needed. */
  const identifies = (botId: string, token: string) => {
    const known = gates.get(botId)
    if (known?.token === token) return known.gate
    known?.cancel()
    let cancelled = false
    let cancelRetry = () => {}
    let resolve = (_gate: IdentifyGate) => {}
    const gate = new Promise<IdentifyGate>((settle) => {
      resolve = settle
    })
    const ask = () =>
      gatewayBot(token).then(
        (gateway) => {
          if (cancelled) return
          if (gateway !== undefined) return resolve(gateFor(botId, gateway.limit))
          // Its shards stop on the next pass, once storage says the bot is offline.
          reject(botId, token).catch((cause) =>
            log(`Taking bot ${botId} offline failed: ${reason(cause)}`),
          )
        },
        (cause) => {
          if (cancelled) return
          log(
            `Bot ${botId} cannot identify yet: asking Discord for its Identify limits failed: ${reason(cause)}. Retrying in a minute.`,
          )
          cancelRetry = clock.schedule(ask, RETRY_MS)
        },
      )
    void ask()
    gates.set(botId, {
      token,
      gate,
      cancel: (instead) => {
        cancelled = true
        cancelRetry()
        if (instead !== undefined) resolve(instead)
      },
    })
    return gate
  }

  const forgetGate = (botId: string) => {
    gates.get(botId)?.cancel()
    gates.delete(botId)
  }

  /**
   * Give the bot of `run`, a shard Discord closed over its shard count, the count Discord advises
   * now. The bot stays online in storage, and each host's next pass ends its shards of the old
   * count and starts those of the new one. Asks again each minute while Discord can't say, or
   * still advises the count it refused.
   */
  const reshard = async (name: string, run: Running): Promise<void> => {
    const { botId, token, shardCount } = run
    // Another host's answer, or a newer token, may have ended the shard here first.
    const over = () => closed || running.get(name) !== run
    await write(lifecycle(botId), async () => {
      if (over()) return
      const gateway = await gatewayBot(token)
      if (over()) return
      if (gateway === undefined) return void (await reject(botId, token))
      if (gateway.shards === shardCount) throw new Error(`Discord still advises ${shardCount}`)
      await vault.reshard(botId, token, shardCount, {
        shardCount: gateway.shards,
        gatewayUrl: gateway.url,
      })
    }).catch((cause) => {
      if (over()) return
      log(`Bot ${botId} has no new shard count yet: ${reason(cause)}. Asking again in a minute.`)
      onlineRetries.set(
        name,
        clock.schedule(() => {
          onlineRetries.delete(name)
          void reshard(name, run)
        }, RETRY_MS),
      )
    })
    await tick()
  }

  /**
   * List the servers of `run`'s bot from Discord's REST API, `SERVERS_PER_PAGE` at a time, since a
   * resumed session never names them. After a failure it goes on from `listed` in a minute, so a
   * rate limit only slows a long list down. Stops once a READY named them, or the shard left.
   */
  const listServers = async (
    name: string,
    run: Running,
    listed: ReadonlyArray<string> = [],
  ): Promise<void> => {
    const over = () => closed || running.get(name) !== run || run.servers.known()
    if (over()) return
    let page: ReadonlyArray<string>
    try {
      const response = await discordFetch(
        `${DISCORD_API_URL}/users/@me/guilds?limit=${SERVERS_PER_PAGE}&after=${listed.at(-1) ?? 0}`,
        {
          headers: { authorization: `Bot ${run.token}` },
          signal: AbortSignal.timeout(GATEWAY_BOT_TIMEOUT_MS),
        },
      )
      if (!response.ok) throw new Error(`Discord answered with ${response.status}`)
      // Read here too, since an answer that is no list would otherwise end the whole host.
      const servers = (await response.json()) as ReadonlyArray<{ readonly id: string }>
      page = servers.map(({ id }) => id)
    } catch (cause) {
      if (over()) return
      log(`Listing bot ${run.botId}'s servers failed: ${reason(cause)}. Retrying in a minute.`)
      listRetries.set(
        name,
        clock.schedule(() => {
          listRetries.delete(name)
          void listServers(name, run, listed)
        }, RETRY_MS),
      )
      return
    }
    const all = [...listed, ...page]
    if (page.length === SERVERS_PER_PAGE) return listServers(name, run, all)
    run.servers.list(all)
  }

  const start = (name: string, bot: OnlineVaultBot, shardId: number) => {
    const { botId, token, shardCount } = bot
    const servers = createServerList()
    // The shard identifies afresh rather than resume a session with other intents, or a stale one.
    const session = bot.sessions.get(shardId)
    const madeWith = tokenMark(token)
    const shard = startShard({
      token,
      gatewayUrl: bot.gatewayUrl,
      clock,
      shardId,
      shardCount,
      intents: intentsOf(bot),
      identifies: () => identifies(botId, token),
      ...(session && { session }),
      onSession: (next) => saveSession(botId, shardId, next && { ...next, madeWith, shardCount }),
      onReady: () => {
        run.ready = true
        log(`Bot ${botId} is online on shard ${shardId} of ${shardCount}.`)
      },
      onDispatch: (event, data, id) => {
        servers.hear(event, data)
        const slice = cache.apply(botId, shardId, event, data)
        voices.get(botId)?.voice.dispatch(shardId, event, data)
        if (event === 'INTERACTION_CREATE' && consent.answer(botId, data)) return
        onDispatch?.(botId, event, data, slice, id)
      },
      onDrop: () => {
        run.ready = false
        voices.get(botId)?.voice.dropped(shardId)
      },
      onIdentifyBudgetSpent: (waitMs) =>
        log(
          `Bot ${botId}'s shard ${shardId} is offline: the bot spent its Gateway Identify budget. Reconnecting in ${Math.ceil(waitMs / 60_000)} minutes.`,
        ),
      onFatal: (code) => {
        if (RESHARD_CLOSE_CODES.has(code)) {
          log(
            `Bot ${botId} needs another shard count than ${shardCount}: Discord closed shard ${shardId} with code ${code}.`,
          )
          run.resharding = true
          return void reshard(name, run)
        }
        const intents = INTENT_CLOSE_CODES.has(code)
        log(
          intents
            ? `Bot ${botId} is offline: Discord refused its Gateway intents with code ${code}. It stays offline until its workflows or its token change.`
            : `Bot ${botId} is offline: Discord closed its Gateway session with code ${code}. It stays offline until its token changes.`,
        )
        // The next pass takes the bot offline, and so stops its shards on every host, unless by
        // then it runs with other intents than Discord refused. Recorded now: a workflow change
        // may update the run before that pass.
        run.fatal = { rejectedCode: code, ranAs: intents ? { intents: run.intents } : {} }
        void tick()
      },
    })
    const run: Running = {
      botId,
      shardId,
      token,
      shardCount,
      shard,
      servers,
      ...gatewayOf(bot),
      ready: false,
    }
    if (bot.presence !== null) shard.updatePresence(JSON.parse(bot.presence))
    running.set(name, run)
    // Beside the connection, so a shard that moved here, or can't connect, is known within a moment.
    void listServers(name, run)
  }

  const gatewayOf = (bot: KnownBot) => ({ intents: bot.intents, presence: bot.presence })

  /** Give a running shard the intents and presence storage has for its bot. */
  const update = (run: Running, bot: KnownBot) => {
    // New intents would have it identify again with the count Discord refused.
    if (run.resharding) return
    if (run.intents !== bot.intents) run.shard.setIntents(intentsOf(bot))
    if (run.presence !== bot.presence && bot.presence !== null) {
      run.shard.updatePresence(JSON.parse(bot.presence))
    }
    Object.assign(run, gatewayOf(bot))
  }

  /** Stop running a shard here, once its last session write lands, and give up its lease. */
  const leave = async (name: string, run: Running, end: boolean) => {
    running.delete(name)
    halt(run, end)
    await flushSessions(run.botId)
    await giveUp(name)
  }

  /**
   * The bots a check-in found online, after taking offline those a shard here was closed for good
   * and those idle for 24 hours without workflows to hold them. Holding a bot counts as using it,
   * so its idle timer never lapses while held: storage releases the hold the moment its last
   * workflow is disabled, and a pass may run before the workflow host starts the timer over.
   */
  const onlineBots = async (found: ReadonlyArray<KnownBot>) => {
    let bots = found
    for (const run of running.values()) {
      if (run.fatal === undefined) continue
      await vault.setOffline(run.botId, run.token, run.fatal)
      // Every shard on this token ends with it, at once: should this pass fail, the bot may come
      // back online with the same token before a shard closed later could take it offline again.
      const ended = [...running].filter(
        ([, other]) => other.botId === run.botId && other.token === run.token,
      )
      await Promise.all(ended.map(([name, other]) => leave(name, other, true)))
      // The check-in read it online still.
      bots = await vault.loadOnline()
    }
    const now = clock.date()
    const online = new Map<string, KnownBot>()
    for (const bot of bots) {
      // Once half the timer has run, so a held bot costs a write twice a day, not every pass.
      if (bot.held && bot.until < now + IDLE_TIMEOUT_MS / 2) {
        await storage.keepBotOnline(bot.botId, now + IDLE_TIMEOUT_MS)
      }
      if (bot.until > now || bot.held) {
        online.set(bot.botId, bot)
      } else if (await storage.setBotOffline(bot.botId, { idleAt: now })) {
        log(`Bot ${bot.botId} went offline after 24 hours without an agent call.`)
      } else {
        // Used since the check-in read it, as by a voice socket here or a call on another host.
        online.set(bot.botId, bot)
      }
    }
    return online
  }

  /** Pin leases this host holds for its voices. */
  const pinned = new Set<string>()

  /**
   * Tell a voice which of its bot's shards here have a live session, as a resume would, so joins
   * waiting on them go ahead. A resume leaves the voice's channels as they are.
   */
  const nudge = (botId: string, voice: Voice) => {
    for (const run of running.values()) {
      if (run.botId === botId && run.ready) voice.dispatch(run.shardId, 'RESUMED', {})
    }
  }

  /**
   * Close the voices of bots gone offline, and pin the shards the rest need to this host. Resolves
   * whether that changed this host's pins.
   */
  const pinVoices = async (
    online: ReadonlyMap<string, KnownBot>,
    previous: ReadonlyMap<string, KnownBot>,
  ) => {
    const now = clock.now()
    const wanted = new Set<string>()
    for (const [botId, { voice, pins }] of voices) {
      // A bot that went offline leaves its voice channels; one not yet online keeps its joins.
      if (!online.has(botId)) {
        if (!previous.has(botId)) continue
        voice.close()
        voices.delete(botId)
        continue
      }
      for (const shardId of keepPins(botId, voice, pins, online, now)) {
        wanted.add(`${PIN_LEASE}${botId}:${shardId}:${self}`)
      }
    }
    let changed = false
    for (const name of wanted) {
      if (leases.holds(name)) continue
      changed = true
      if (await leases.claim(name)) pinned.add(name)
    }
    for (const name of pinned) {
      if (wanted.has(name)) continue
      changed = true
      pinned.delete(name)
      await leases.release(name)
    }
    return changed
  }

  /**
   * Drop the pins a voice no longer needs, and point the rest at their servers' shards under the
   * bot's current shard count, including those asked for before this host knew it. Returns the
   * shards the rest pin.
   */
  const keepPins = (
    botId: string,
    voice: Voice,
    pins: Map<string, Pin>,
    online: ReadonlyMap<string, KnownBot>,
    now: number,
  ) => {
    const shardCount = online.get(botId)?.shardCount ?? 1
    let resolved = false
    const kept: number[] = []
    for (const [guildId, pin] of pins) {
      // Every pass, not only the first: a bot back with another shard count moves its servers.
      const shardId = shardOfGuild(guildId, shardCount)
      if (pin.shardId !== shardId) {
        pin.shardId = shardId
        resolved = true
      }
      if (!voice.joined(guildId) && now - pin.at >= PIN_MS) pins.delete(guildId)
      else kept.push(pin.shardId)
    }
    // Its waiting joins look again now that their servers' shards are known, or have moved.
    if (resolved) nudge(botId, voice)
    return kept
  }

  /** The host each pinned shard must run on, by shard lease, from the live leases' names. */
  const pinHosts = (live: ReadonlyArray<string>) => {
    const hosts = new Map<string, string>()
    for (const name of live) {
      if (!name.startsWith(PIN_LEASE)) continue
      // Host names are URLs, so they hold colons too.
      const [botId = '', shardId = '', ...host] = name.slice(PIN_LEASE.length).split(':')
      const key = shardLease(botId, Number(shardId))
      const pinHost = host.join(':')
      const current = hosts.get(key)
      if (current === undefined || pinHost < current) hosts.set(key, pinHost)
    }
    return hosts
  }

  /** Claim and start the assigned shards no host holds. */
  const takeOver = async (assigned: ReadonlyMap<string, { bot: KnownBot; shardId: number }>) => {
    // This pass may have outlasted its host lease while reading storage or handing shards over.
    if (!leases.holds(hostLease)) return
    const claimed = (
      await Promise.all(
        [...assigned].map(async ([name, { bot, shardId }]) =>
          !running.has(name) && (await leases.claim(name))
            ? [{ name, botId: bot.botId, shardId, shardCount: bot.shardCount }]
            : [],
        ),
      )
    ).flat()
    if (claimed.length === 0) return
    // Read sessions again: a host that just handed a shard over saved it before releasing, and
    // this host may be saving one it stopped. Only those bots': another bot's write may be slow.
    await Promise.all([...new Set(claimed.map(({ botId }) => botId))].map(flushSessions))
    const fresh = new Map((await vault.loadOnline()).map((bot) => [bot.botId, bot]))
    for (const { name, botId, shardId, shardCount } of claimed) {
      const bot = fresh.get(botId)
      // The read may have outlasted the lease.
      const gone = closed || !leases.holds(name)
      // Resharded since the pass read it: the next one starts the new count, once the old one ended.
      if (gone || bot === undefined || bot.shardCount !== shardCount) {
        await giveUp(name)
        continue
      }
      // Its token may be newer than the pass's read; routes and voice use the shards' token.
      known.set(botId, bot)
      start(name, bot, shardId)
    }
  }

  /** Shards here assigned to this host, by lease: rendezvous over the live hosts, or a pin. */
  const assignment = (
    online: ReadonlyMap<string, KnownBot>,
    hosts: ReadonlyArray<string>,
    pins: ReadonlyMap<string, string>,
  ) => {
    const assigned = new Map<string, { bot: KnownBot; shardId: number }>()
    for (const bot of online.values()) {
      for (let shardId = 0; shardId < bot.shardCount; shardId += 1) {
        const name = shardLease(bot.botId, shardId)
        // A server's shard runs where the bot's voice in it does.
        const pin = pins.get(name)
        const owner = pin !== undefined && hosts.includes(pin) ? pin : undefined
        if ((owner ?? shardOwner(hosts, bot.botId, shardId)) !== self) continue
        assigned.set(name, { bot, shardId })
      }
    }
    return assigned
  }

  /**
   * Leases this host holds for nothing, and those it should hold: a shard claimed in a pass that
   * failed before starting it gives its lease back, and the REST owner of an online bot keeps the
   * bot's lease, so its schedules run here without an agent call.
   */
  const tidyLeases = async (online: ReadonlyMap<string, KnownBot>) => {
    for (const name of leases.names()) {
      if (!name.startsWith(SHARD_LEASE) || running.has(name)) continue
      // A shard stopped between passes may still be saving the session its next host starts from.
      await flushSessions(botOfShardLease(name))
      await giveUp(name)
    }
    for (const botId of online.keys()) {
      if (owns(botId) && !leases.holds(restLease(botId))) await leases.claim(restLease(botId))
    }
  }

  /** Take the requests waiting in storage. */
  const takeRequests = async () => {
    const now = clock.date()
    const until = now + RETRY_MS
    const requests = await storage.takeBotRequests({ now, until }).catch((cause) => {
      log(`Taking requests to bring bots online failed: ${reason(cause)}`)
      return []
    })
    // Beside the pass, which would otherwise wait on Discord; each starts another once it's done.
    for (const request of requests) void accept(request, until)
  }

  /**
   * Renew this host's leases and run exactly the shards assigned to it among the live hosts. A
   * pass that finds nothing changed makes one storage request, since every host makes a pass every
   * `RECONCILE_MS` and Cloudflare bills each request.
   */
  const reconcile = async () => {
    const { live, bots } = await leases.checkIn([HOST_LEASE, PIN_LEASE])
    if ('failed' in bots) throw new Error(`Reading the online bots failed: ${bots.failed}`)
    if (bots.requested) await takeRequests()
    // The check-in counted this host among the live ones only if it held its lease by then.
    const counted = leases.holds(hostLease)
    const member = counted || (await leases.claim(hostLease))
    const hosts = (counted ? live : await leases.live(HOST_LEASE))
      .filter((name) => name.startsWith(HOST_LEASE))
      .map((name) => name.slice(HOST_LEASE.length))
    // An agent's voice socket keeps its bot online.
    for (const [botId, { voice }] of voices) {
      if (voice.streaming()) await storage.keepBotOnline(botId, clock.date() + IDLE_TIMEOUT_MS)
    }
    const online = await onlineBots(vault.openOnline(bots.online))
    const previous = known
    known = online
    await tidyLeases(online)
    const pins = pinHosts((await pinVoices(online, previous)) ? await leases.live(PIN_LEASE) : live)
    const assigned = member ? assignment(online, hosts, pins) : new Map()
    await Promise.all(
      [...running].flatMap(([name, run]) => {
        const bot = online.get(run.botId)
        const current = bot?.token === run.token && bot.shardCount === run.shardCount
        if (current && assigned.has(name)) {
          update(run, bot)
          return []
        }
        // Every shard of a new count identifies, so ask Discord afresh how many Identifies are left.
        if (bot !== undefined && bot.shardCount !== run.shardCount) forgetGate(run.botId)
        // Offline, a new token, or a new shard count end the session; a move hands it over.
        return [leave(name, run, !current)]
      }),
    )
    await takeOver(assigned)
    for (const botId of gates.keys()) {
      if (![...running.values()].some((run) => run.botId === botId)) forgetGate(botId)
    }
  }

  let ticking: Promise<void> | undefined
  let queued: Promise<void> | undefined
  /**
   * Reconcile now, or again right after a pass already under way. Resolves once a pass that
   * started after the call has finished.
   */
  const tick = (): Promise<void> => {
    if (closed) return Promise.resolve()
    if (ticking !== undefined) {
      queued ??= ticking.then(() => {
        queued = undefined
        return tick()
      })
      return queued
    }
    ticking = reconcile()
      .catch((cause) => log(`Catching up with the bots in storage failed: ${reason(cause)}`))
      .finally(() => {
        ticking = undefined
      })
    return ticking
  }
  let renewing = false
  /** Renew this host's leases, unless a renewal is already under way. */
  const renew = async () => {
    if (renewing) return
    renewing = true
    try {
      await leases.renew()
    } catch (cause) {
      log(`Renewing this host's leases failed: ${reason(cause)}`)
    } finally {
      renewing = false
    }
  }
  let cancelLoop = () => {}
  const loop = () => {
    cancelLoop = clock.schedule(() => {
      // A pass renews only as it starts, and one waiting on a slow write may outlast the leases.
      if (ticking !== undefined) void renew()
      void tick()
      loop()
    }, RECONCILE_MS)
  }
  void tick()
  loop()

  /**
   * Ask Discord how to shard the bot, then bring it online on every host; with `onlyHeld`, unless it
   * was let go meanwhile.
   */
  const bringOnline = async (botId: string, token: string, onlyHeld = false) => {
    let gateway: GatewayBot | undefined
    try {
      gateway = await gatewayBot(token)
    } catch (cause) {
      if (closed) return
      log(
        `Bot ${botId} is offline: asking Discord how to shard it failed: ${reason(cause)}. Retrying in a minute.`,
      )
      onlineRetries.set(
        botId,
        clock.schedule(() => {
          onlineRetries.delete(botId)
          // By then a newer token may be stored, by another host, or the bot let go.
          void wake(botId, onlyHeld ? undefined : token)
        }, RETRY_MS),
      )
      return
    }
    // Closed while Discord answered: another host may already have the bot online, and bringing
    // it online again would end the sessions it saved.
    if (closed) return
    if (gateway === undefined) return void (await reject(botId, token))
    // Another host may have brought the bot online meanwhile, maybe with a newer token.
    const online = {
      shardCount: gateway.shards,
      gatewayUrl: gateway.url,
      until: clock.date() + IDLE_TIMEOUT_MS,
    }
    const started = await vault.setOnline(botId, token, online, onlyHeld)
    if (!started) return
    // This host already knows the limits, should any of its shards identify. A pass that heard of the
    // bot first may have started them, waiting on a gate that asks Discord again: they get this one.
    const gate = gateFor(botId, gateway.limit)
    const asking = gates.get(botId)
    asking?.cancel(asking.token === token ? gate : undefined)
    gates.set(botId, { token, gate: Promise.resolve(gate), cancel: () => {} })
  }

  const use = async (botId: string, token: string): Promise<void> => {
    if (closed) return
    onlineRetries.get(botId)?.()
    onlineRetries.delete(botId)
    const queued = unrecorded.has(botId)
    unrecorded.set(botId, token)
    if (queued) return writes.get(lifecycle(botId))
    await record(botId, token)
    // A bot this host doesn't know online yet may have just come online: start its shards here,
    // and make its voice available, without waiting for the next pass. Outside the bot's write
    // chain, which the pass waits on.
    if (!known.has(botId)) await tick()
  }

  const record = (botId: string, token: string) =>
    write(lifecycle(botId), async () => {
      const latest = unrecorded.get(botId) ?? token
      unrecorded.delete(botId)
      // Queued behind work that outlasted close: another host serves the bot now.
      if (closed) return
      const stored = await vault.load(botId)
      if (stored?.token === latest) {
        // A token stored before tokens had marks gets one, so central's calls find it.
        if (stored.tokenMark === null) await vault.mark(botId, latest)
        // Discord refused it on the Gateway; a new token, or for intents new workflows, bring the
        // bot back.
        if (stored.rejectedCode !== null) return
        if (await storage.keepBotOnline(botId, clock.date() + IDLE_TIMEOUT_MS)) return
      } else {
        // A reset token invalidates the old sessions, so start over with the new one.
        await vault.store(botId, latest)
      }
      await bringOnline(botId, latest)
    }).catch((cause) => log(`Bot ${botId} stays offline: ${reason(cause)}`))

  /** Whether Discord accepts `token` as the bot `botId`. */
  const isBot = async (botId: string, token: string) => {
    const response = await discordFetch(`${DISCORD_API_URL}/users/@me`, {
      headers: { authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(GATEWAY_BOT_TIMEOUT_MS),
    })
    if (response.status === UNAUTHORIZED) return false
    if (!response.ok) throw new Error(`Discord answered GET /users/@me with ${response.status}`)
    const user = (await response.json()) as { readonly id?: string; readonly bot?: boolean }
    return user.id === botId && user.bot === true
  }

  /**
   * Bring an offline bot online from its stored token: while it is held, or, for an agent call that
   * brought `token`, while that is still the token stored, or, `byAgent`, for an agent that acts as it
   * on whichever token is stored.
   */
  const wake = (botId: string, token?: string, byAgent = false) =>
    write(lifecycle(botId), async () => {
      if (closed) return
      const stored = await vault.load(botId)
      if (stored === undefined) return log(`Bot ${botId} stays offline: it has no stored token.`)
      const wanted = byAgent || (token === undefined ? stored.held : stored.token === token)
      // Discord refused its token, or intents its workflows still declare.
      if (!wanted || stored.rejectedCode !== null || stored.online !== undefined) return
      await bringOnline(botId, stored.token, !byAgent && token === undefined)
    }).catch((cause) => log(`Bot ${botId} stays offline: ${reason(cause)}`))

  /**
   * A request storage holds for the bot: an agent call central recorded with a token, run as `use`
   * runs one here, or, without one, a bot held online or an agent acting as it, which bring it online
   * on its stored token. A token isn't stored until this host has checked it with Discord. A bot has
   * one request at a time, so a token that turns out bad may have joined one that needed none, which
   * still counts: anyone can call with a forgery. Rejects while the token is neither stored nor
   * refused, as when Discord can't say or storage fails.
   */
  const answer = async ({ botId, handoff: sealed, byAgent }: BotRequest): Promise<void> => {
    const onStoredToken = async () => {
      await wake(botId, undefined, byAgent)
      if (!known.has(botId)) await tick()
    }
    if (sealed === null) return onStoredToken()
    let token: string
    try {
      if (handoff === undefined) throw new Error('this host has no key for tokens from central')
      token = handoff.open(botId, sealed)
    } catch (cause) {
      log(`Bot ${botId}: opening an agent call's token failed: ${reason(cause)}`)
      return onStoredToken()
    }
    if (!(await isBot(botId, token))) {
      log(`Bot ${botId}: Discord refused the token an agent call gave for it.`)
      return onStoredToken()
    }
    await use(botId, token)
    // `use` only logs a failed write, so storage says whether it has the token.
    if ((await vault.load(botId))?.token !== token) throw new Error("the token wasn't stored")
  }

  /**
   * Answer a request this host has taken until `until`, then remove it from storage. One it can't
   * answer stays there, for whichever host makes a pass after `until`, even once this one is gone.
   */
  const accept = async (request: BotRequest, until: number): Promise<void> => {
    try {
      await answer(request)
      await storage.finishBotRequest(request, until)
    } catch (cause) {
      if (closed) return
      log(
        `Bot ${request.botId}: answering an agent call's request for it failed: ${reason(cause)}. Retrying in a minute.`,
      )
    }
  }

  const own = async (botId: string) =>
    !closed && (leases.holds(restLease(botId)) || leases.claim(restLease(botId)))

  return {
    use,
    own,
    // While closing too, until the leases go: accepted events still run on the bot's limiter.
    serves: (botId) => leases.holds(restLease(botId)),
    hold: async (botId, intents) => {
      if (closed) return
      if (intents === undefined) holding.delete(botId)
      else holding.add(botId)
      // Storage reads the hold and its intents from the enabled workflows, and lets refused
      // intents try again; releasing starts the idle timer over.
      await write(lifecycle(botId), async () => {
        if (closed) return
        if (intents === undefined)
          await storage.keepBotOnline(botId, clock.date() + IDLE_TIMEOUT_MS)
        // A storage Worker from before workflow changes did so leaves refused intents to this
        // host: storing the token again clears them.
        const stored = await vault.load(botId)
        if (stored?.rejectedCode != null && INTENT_CLOSE_CODES.has(stored.rejectedCode))
          await vault.store(botId, stored.token)
      }).catch((cause) => log(`Bot ${botId} stays offline: ${reason(cause)}`))
      if (intents !== undefined) await wake(botId)
      // This host's shards take up new intents before this resolves; other hosts' on their next
      // pass.
      await tick()
    },
    updatePresence: async (botId, presence) => {
      const json = JSON.stringify(presence)
      if (!(await storage.setBotPresence(botId, json))) throw new Error(`Bot ${botId} is offline.`)
      // Other hosts set it on their next pass.
      for (const run of running.values()) {
        if (run.botId !== botId) continue
        run.shard.updatePresence(presence)
        run.presence = json
      }
    },
    tokenOf: (botId) => known.get(botId)?.token,
    storedToken: async (botId) => (await vault.load(botId))?.token,
    voice: (botId) => {
      if (closed) return undefined
      const existing = voices.get(botId)
      if (existing !== undefined) return existing.voice
      const pins = new Map<string, Pin>()
      const voice = createVoice({
        botId,
        shardOf: (guildId) => {
          const shardCount = known.get(botId)?.shardCount
          const shardId = shardCount === undefined ? undefined : shardOfGuild(guildId, shardCount)
          const fresh = !pins.has(guildId)
          pins.set(guildId, { shardId, at: clock.now() })
          // Bring the server's shard here now, rather than on the next pass.
          if (fresh) void tick()
          return shardId
        },
        send: (shardId, payload) =>
          running.get(shardLease(botId, shardId))?.shard.send(payload) ?? false,
        consent: {
          notice: async (channelId, use) => {
            const token = known.get(botId)?.token
            return token === undefined
              ? { refused: 'The bot is offline.' }
              : consent.notice(botId, token, channelId, use)
          },
          noticeGone: async (channelId, messageId) => {
            const token = known.get(botId)?.token
            return token === undefined
              ? undefined
              : consent.noticeGone(botId, token, channelId, messageId)
          },
          // Without the feed, everyone counts as opted out.
          optedOut: async (guildId, userId) =>
            !feedLive || (await consent.optedOut(botId, guildId, userId)),
        },
        clock,
        log,
      })
      voices.set(botId, { voice, pins })
      // Shards here that started before the voice existed can carry its joins already.
      nudge(botId, voice)
      return voice
    },
    holds: (botId) => holding.has(botId),
    follow: (botId, intents) => {
      if (closed) return
      if (intents === undefined) holding.delete(botId)
      else holding.add(botId)
    },
    close: () => {
      closing ??= (async () => {
        closed = true
        cancelLoop()
        await ticking
        for (const cancel of onlineRetries.values()) cancel()
        onlineRetries.clear()
        for (const cancel of listRetries.values()) cancel()
        listRetries.clear()
        for (const { cancel } of gates.values()) cancel()
        gates.clear()
        // Voice cannot move between processes, so bots leave their voice channels first.
        for (const { voice } of voices.values()) voice.close()
        for (const run of running.values()) halt(run)
        running.clear()
        voices.clear()
        // Sessions only: the next agent call makes a token or online-state write again.
        await sessionWrites()
        // One last try at failed writes, so the next host starts from the newest state.
        for (const { botId, shardId, session, hold } of retries.values()) {
          saveSession(botId, shardId, session, hold)
        }
        await sessionWrites()
        for (const { cancel } of retries.values()) cancel()
        retries.clear()
        if (drain !== undefined) {
          // The passes that renew the leases have stopped, so this buys the drain its time. Not
          // waited for: storage may be slow, and a renewal after the release below does nothing.
          void leases
            .renew()
            .catch((cause) => log(`Renewing this host's leases failed: ${reason(cause)}`))
          await drain()
        }
        // Other hosts take this host's shards and bots as soon as its leases are gone; if releasing
        // fails, once they expire.
        await leases
          .close()
          .catch((cause) => log(`Releasing this host's leases failed: ${reason(cause)}`))
        await (await watching)()
      })()
      return closing
    },
  }
}
