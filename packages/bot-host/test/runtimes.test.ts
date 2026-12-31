import type { Storage } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it, vi } from 'vitest'
import { shardOwner } from '../src/assign.ts'
import type { Clock } from '../src/clock.ts'
import { LEASE_TTL_MS } from '../src/leases.ts'
import {
  type BotRuntimesOptions,
  createBotRuntimes,
  DISCORD_API_URL,
  IDLE_TIMEOUT_MS,
  RECONCILE_MS,
} from '../src/runtimes.ts'
import { fakeGateway, manualClock } from '../src/testing.ts'
import { createHandoff, createTokenVault, tokenMark } from '../src/vault.ts'

/** `GUILDS` and `GUILD_VOICE_STATES`, which every bot identifies with for voice. */
const VOICE_INTENTS = 129
const BOT_ID = '345678901234567890'
const OTHER_BOT_ID = '456789012345678901'
const KEY = Buffer.alloc(32, 1)
const HOUR = 60 * 60 * 1000
/** Discord's five seconds between Identifies in a bucket, plus a second kept in hand. */
const TURN_MS = 6_000
const ACTOR_ID = '234567890123456789'

/** Enable a workflow declaring `intents` for the bot, as the workflow tools store it. */
const enableWorkflow = async (storage: Storage, name: string, intents: number) => {
  await storage.publishWorkflow({
    botId: BOT_ID,
    name,
    source: '',
    grants: { operations: [], families: [], hosts: [] },
    events: [],
    intents,
    actorId: ACTOR_ID,
  })
  await storage.setEnabledRevision(BOT_ID, name, 1, ACTOR_ID, new Date())
}

type Gateway = Awaited<ReturnType<typeof fakeGateway>>
const identifyShard = (gateway: Gateway) =>
  gateway.connections.map(
    (connection) =>
      (connection.received.find((p) => p.op === 2)?.d as { shard: number[] } | undefined)?.shard,
  )

/** Each Identify's shard as `id/count`, sorted, since shards connect concurrently. */
const identified = (gateway: Gateway) =>
  identifyShard(gateway)
    .filter((shard) => shard !== undefined)
    .map(([id, count]) => `${id}/${count}`)
    .sort()

/** The connection that identified as shard `shardId`. */
const shardConnection = (gateway: Gateway, shardId: number) =>
  gateway.connections[identifyShard(gateway).findIndex((shard) => shard?.[0] === shardId)]

/** The sequence number stored for each of the bot's shards. */
const storedSequences = async (storage: Storage) => {
  const [bot] = await createTokenVault(KEY, storage).loadOnline()
  return Object.fromEntries(
    [...(bot?.sessions ?? [])].map(([id, session]) => [id, session.sequence]),
  )
}

/**
 * A bot host named `self` on `storage`. Leases outlast the hours single-host tests jump, since
 * their lapses are proven in the multi-host tests.
 */
const startHost = (
  storage: Storage,
  clock: Clock,
  discordFetch: typeof fetch,
  options: Partial<BotRuntimesOptions> = {},
) =>
  createBotRuntimes({
    vault: createTokenVault(KEY, storage),
    storage,
    clock,
    log: () => {},
    self: 'host-a',
    discordFetch,
    leaseTtlMs: 100 * HOUR,
    ...options,
  })

/**
 * `storage`, and `renewed(at)`, which resolves once a pass has renewed its leases at `at`. A test
 * moving the clock past a host's reliable window while its renewal is still on the wire makes
 * that host give up leases it holds, so it waits for the renewal first.
 */
const watchRenewals = (storage: Storage) => {
  const renewedAt = new Set<number>()
  return {
    storage: {
      ...storage,
      checkIn: async (...args) => {
        const found = await storage.checkIn(...args)
        renewedAt.add(args[1])
        return found
      },
      renewLeases: async (...args) => {
        const renewed = await storage.renewLeases(...args)
        renewedAt.add(args[1])
        return renewed
      },
    } satisfies Storage,
    /** Resolve once storage answered a renewal made at `at` or later. */
    renewed: (at: number) =>
      vi.waitFor(() => expect(Math.max(...renewedAt)).toBeGreaterThanOrEqual(at)),
  }
}

/** Resolve once `count` bot hosts hold a live membership lease. */
const hostsLive = (storage: Storage, clock: Clock, count: number) =>
  vi.waitFor(async () =>
    expect(await storage.liveLeases('host:', clock.date())).toHaveLength(count),
  )

it('leaves a bot Discord rejected offline until its token changes', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway()
  const clock = manualClock()
  const bots = startHost(storage, clock, gateway.discordFetch())

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))
  // Authentication failed: the token was reset.
  gateway.connections[0]?.close(4004)
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4004))

  await bots.use(BOT_ID, 'private-token-a')
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(gateway.connections).toHaveLength(1)

  await bots.use(BOT_ID, 'private-token-b')
  // It waits out the turn of the last Identify.
  clock.advance(TURN_MS)
  await vi.waitFor(() => expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 2 }))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps trying to take a rejected bot offline until storage answers', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const setBotOffline = vi
    .fn(storage.setBotOffline)
    .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
  const bots = startHost({ ...storage, setBotOffline }, clock, gateway.discordFetch())

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))
  gateway.connections[0]?.close(4004)
  await vi.waitFor(() => expect(setBotOffline).toHaveBeenCalledTimes(1))
  clock.advance(RECONCILE_MS)
  await vi.waitFor(async () => expect((await storage.loadBot(BOT_ID))?.rejectedCode).toBe(4004))
  expect(gateway.connections).toHaveLength(1)

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('resumes an online bot after a restart without asking Discord first', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway()
  const clock = manualClock()
  const before = startHost(storage, clock, gateway.discordFetch())

  await before.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))
  gateway.connections[0]?.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: {} })
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 2 }))
  await before.close()
  // Any close but 1000 or 1001 keeps the session resumable.
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))

  // The next process shares nothing with the last but the database and the vault key, and
  // Discord's REST API is down.
  const down = vi.fn(async (_url: string) => new Response(null, { status: 503 }))
  const after = startHost(storage, clock, down as typeof fetch)
  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toEqual({
      op: 6,
      d: { token: 'private-token-a', session_id: 'fake-session', seq: 2 },
    }),
  )
  // Discord replays what happened during the restart.
  gateway.connections[1]?.send({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: {} })
  gateway.connections[1]?.send({ op: 0, t: 'RESUMED', s: 4, d: {} })
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 4 }))
  // It asked only for the bot's servers, which nothing here waits on.
  expect(down.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/api/v10/users/@me/guilds',
  ])

  await after.close()
  await gateway.close()
  await storage.close()
})

it('finishes what its shards handed on once as it closes, while it still holds them', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway()
  const clock = manualClock()
  const shards = () => storage.liveLeases('shard:', clock.date())
  /** How many shards were still held at each drain. */
  const drained: number[] = []
  const bots = startHost(storage, clock, gateway.discordFetch(), {
    drain: async () => {
      await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBeDefined())
      drained.push((await shards()).length)
    },
  })
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))

  // The server closes it as it stops serving, and again as it releases it.
  await Promise.all([bots.close(), bots.close()])
  await bots.close()

  expect(drained).toEqual([1])
  expect(await shards()).toEqual([])
  await gateway.close()
  await storage.close()
})

it('finishes and lets go of its shards as it closes, while storage doesn’t answer a renewal', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway()
  const clock = manualClock()
  const drain = vi.fn(async () => {})
  const stuck: Storage = { ...storage, renewLeases: () => new Promise(() => {}) }
  const bots = startHost(stuck, clock, gateway.discordFetch(), { drain })
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))

  await bots.close()

  expect(drain).toHaveBeenCalledTimes(1)
  expect(await storage.liveLeases('shard:', clock.date())).toEqual([])
  await gateway.close()
  await storage.close()
})

it('brings back a bot whose session Discord invalidated just before a restart', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway()
  const clock = manualClock()
  const before = startHost(storage, clock, gateway.discordFetch())

  await before.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))
  // The restart lands while the shard waits to identify afresh.
  gateway.connections[0]?.send({ op: 9, d: false })
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))
  await before.close()

  const after = startHost(storage, clock, gateway.discordFetch())
  // It resumes the stale session; Discord's answer to that is proven in the shard suite.
  await vi.waitFor(() => expect(gateway.connections[1]?.received[0]?.op).toBe(6))

  await after.close()
  await gateway.close()
  await storage.close()
})

it('retries a failed session store, so an online bot still resumes after a restart', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const vault = createTokenVault(KEY, storage)
  const storeSession = vi
    .fn(vault.storeSession)
    .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
  const bots = startHost(storage, clock, gateway.discordFetch(), {
    vault: { ...vault, storeSession },
  })

  // READY is the only dispatch, and storing it fails.
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(storeSession).toHaveBeenCalledTimes(1))
  expect(await storedSequences(storage)).toEqual({})

  clock.advance(60_000)
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('runs every shard Discord recommends, one Identify per concurrency bucket at a time', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const onDispatch = vi.fn()
  const bots = startHost(storage, clock, gateway.discordFetch({ shards: 4, maxConcurrency: 2 }), {
    onDispatch,
  })

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections).toHaveLength(4))
  // Buckets are shard ID mod 2. Each lets one shard identify, and the other waits a turn.
  await vi.waitFor(() => expect(identified(gateway)).toHaveLength(2))
  await new Promise((resolve) => setTimeout(resolve, 100))
  const buckets = identified(gateway).map((shard) => Number(shard.split('/')[0]) % 2)
  expect(buckets.sort()).toEqual([0, 1])
  clock.advance(TURN_MS)
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/4', '1/4', '2/4', '3/4']))

  // Each shard's guilds send their own events, and all of them reach the bot's runtime.
  for (const shardId of [0, 1, 2, 3]) {
    shardConnection(gateway, shardId)?.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { shardId } })
  }
  await vi.waitFor(() => {
    for (const shardId of [0, 1, 2, 3]) {
      expect(onDispatch).toHaveBeenCalledWith(
        BOT_ID,
        'MESSAGE_CREATE',
        { shardId },
        undefined,
        // Its session and sequence number, which Discord repeats when it replays the event.
        'fake-session:2',
      )
    }
  })

  await bots.close()
  await gateway.close()
  await storage.close()
})

it("tells the dashboard each shard's Gateway state as its connection changes", async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  // Storage reads leases by the real time, so the test's clock starts there.
  const clock = manualClock(0.5, Date.now())
  const bots = startHost(storage, clock, gateway.discordFetch({ shards: 2, maxConcurrency: 2 }))
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/2', '1/2']))
  await storage.linkBot(ACTOR_ID, BOT_ID, tokenMark('private-token-a'))
  /** The states storage has once the next pass has told it. */
  const told = async (states: ReadonlyArray<string>) => {
    await Promise.all(gateway.connections.map((connection) => connection.delivered()))
    clock.advance(RECONCILE_MS)
    await vi.waitFor(async () =>
      expect((await storage.linkedBots(ACTOR_ID, 0))[0]?.shards).toEqual(states),
    )
  }
  await told(['ready', 'ready'])

  // Shard 1 drops, and Discord never lets the next connection resume.
  shardConnection(gateway, 1)?.close(4000)
  await vi.waitFor(() => expect(shardConnection(gateway, 1)?.closeCode).toBe(4000))
  await told(['ready', 'resuming'])

  await bots.close()
  await gateway.close()
  expect((await storage.linkedBots(ACTOR_ID, 0))[0]?.shards).toEqual([null, null])
  await storage.close()
})

it('identifies no more shards than half the Identifies Discord says remain', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const bots = startHost(
    storage,
    clock,
    gateway.discordFetch({ shards: 4, maxConcurrency: 4, remaining: 4 }),
  )

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toHaveLength(2))
  clock.advance(HOUR)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(identified(gateway)).toHaveLength(2)

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('reconnects a dropped shard on its own, resuming its session', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const bots = startHost(storage, clock, gateway.discordFetch({ shards: 2, maxConcurrency: 2 }))

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/2', '1/2']))
  const dropped = shardConnection(gateway, 1)
  dropped?.send({ op: 0, t: 'MESSAGE_CREATE', s: 5, d: {} })
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1, 1: 5 }))

  dropped?.close(4000)
  await vi.waitFor(() => expect(dropped?.closeCode).toBe(4000))
  clock.advance(500)
  await vi.waitFor(() =>
    expect(gateway.connections[2]?.received[0]).toMatchObject({ op: 6, d: { seq: 5 } }),
  )
  expect(shardConnection(gateway, 0)?.closeCode).toBeUndefined()
  expect(identified(gateway)).toEqual(['0/2', '1/2'])

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('resumes a multi-shard bot with its stored shard count, before Discord says its limits', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const before = startHost(storage, clock, gateway.discordFetch({ shards: 2, maxConcurrency: 2 }))

  await before.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1, 1: 1 }))
  await before.close()
  // Shard 1's session is gone, so it identifies afresh.
  const lease = `shard:${BOT_ID}:1`
  const { hold } = await storage.claimLease(lease, 'test', clock.date(), 1)
  await createTokenVault(KEY, storage).clearSession(BOT_ID, 1, { lease, hold })
  await storage.releaseLease({ lease, hold })

  // The bot grew meanwhile, and Discord's REST API answers only after a minute.
  const discordFetch = vi
    .fn(gateway.discordFetch({ shards: 3 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
  const after = startHost(storage, clock, discordFetch)
  await vi.waitFor(() => expect(gateway.connections[2]?.received[0]?.op).toBe(6))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(identified(gateway)).toEqual(['0/2', '1/2'])

  clock.advance(60_000)
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/2', '1/2', '1/2']))
  expect(gateway.connections).toHaveLength(4)

  await after.close()
  await gateway.close()
  await storage.close()
})

it('gives a bot that outgrew its shards Discord’s new count by itself, without going offline', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let shards = 1
  const bots = startHost(storage, clock, (input, init) =>
    gateway.discordFetch({ shards, maxConcurrency: 2 })(input, init),
  )

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))
  const before = (await storage.loadBot(BOT_ID))?.online
  shards = 2
  // Sharding required: the bot is in too many guilds for one shard.
  gateway.connections[0]?.close(4011)

  await vi.waitFor(() => {
    clock.advance(1_000)
    expect(identified(gateway)).toEqual(['0/1', '0/2', '1/2'])
  })
  // Its time online is still the agent's last call's.
  expect((await storage.loadBot(BOT_ID))?.online).toEqual({ ...before, shardCount: 2 })

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('asks again each minute while Discord advises the shard count it refused', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let shards = 1
  const log = vi.fn()
  const bots = startHost(
    storage,
    clock,
    (input, init) => gateway.discordFetch({ shards, maxConcurrency: 2 })(input, init),
    { log },
  )
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  gateway.connections[0]?.close(4011)
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringContaining('still advises 1')),
  )
  // Neither an agent call nor a workflow's new intents identify with the refused count again.
  await bots.use(BOT_ID, 'private-token-a')
  await enableWorkflow(storage, 'reactions', 1 << 10)
  clock.advance(RECONCILE_MS)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(gateway.connections).toHaveLength(1)

  shards = 2
  clock.advance(60_000)
  await vi.waitFor(() => {
    clock.advance(1_000)
    expect(identified(gateway)).toEqual(['0/1', '0/2', '1/2'])
  })

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('spends no more than half the Identifies Discord says are left on a new shard count', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let advice = { shards: 1, remaining: 1000 }
  const bots = startHost(storage, clock, (input, init) =>
    gateway.discordFetch({ ...advice, maxConcurrency: 4 })(input, init),
  )
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  // Its other clients spent most of the day's budget since.
  advice = { shards: 4, remaining: 4 }
  gateway.connections[0]?.close(4011)
  const fresh = () => identified(gateway).filter((shard) => shard.endsWith('/4'))
  await vi.waitFor(() => {
    clock.advance(1_000)
    expect(fresh()).toHaveLength(2)
  })
  clock.advance(10 * TURN_MS)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(fresh()).toHaveLength(2)

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps asking Discord how to shard a bot until it answers', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const discordFetch = vi
    .fn(gateway.discordFetch())
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
  const bots = startHost(storage, clock, discordFetch)

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(discordFetch).toHaveBeenCalledTimes(1))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(gateway.connections).toHaveLength(0)

  clock.advance(60_000)
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('leaves a newer token stored when it tries an older one again', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let failing = true
  const bots = startHost(storage, clock, async (...request) =>
    failing ? new Response(null, { status: 500 }) : gateway.discordFetch()(...request),
  )
  await bots.use(BOT_ID, 'private-token-a')

  // The token is reset, and another host stores the new one, before this host tries again.
  failing = false
  const vault = createTokenVault(KEY, storage)
  await vault.store(BOT_ID, 'private-token-b')
  clock.advance(60_000)
  await new Promise((resolve) => setTimeout(resolve, 200))

  expect((await vault.load(BOT_ID))?.token).toBe('private-token-b')
  expect(gateway.connections).toEqual([])
  await bots.close()
  await gateway.close()
  await storage.close()
})

it("spreads a bot's shards across hosts, and a leaving host's shards resume on the others", async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const discordFetch = gateway.discordFetch({ shards: 8, maxConcurrency: 8 })
  const heard: Array<{ host: string; shardId: unknown }> = []
  const hosts = ['host-a', 'host-b', 'host-c'].map((self) =>
    startHost(storage, clock, discordFetch, {
      self,
      onDispatch: (_, event, data) => {
        if (event === 'MESSAGE_CREATE')
          heard.push({ host: self, ...(data as { shardId: unknown }) })
      },
    }),
  )
  await hostsLive(storage, clock, 3)

  await hosts[0]?.use(BOT_ID, 'private-token-a')
  // A pass for the other hosts, and a whole turn: a shard whose claim on one was still out while the
  // clock moved takes the next.
  clock.advance(TURN_MS)
  await vi.waitFor(() => expect(identified(gateway)).toHaveLength(8))
  expect(identified(gateway)).toEqual(['0/8', '1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8'])
  for (let shardId = 0; shardId < 8; shardId += 1) {
    shardConnection(gateway, shardId)?.send({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 10 + shardId,
      d: { shardId },
    })
  }
  // Each shard runs on exactly one host, and the bot runs on more than one.
  await vi.waitFor(() => expect(heard).toHaveLength(8))
  expect(new Set(heard.map(({ shardId }) => shardId)).size).toBe(8)
  const ran = new Map(heard.map(({ host, shardId }) => [shardId, host]))
  expect(new Set(ran.values()).size).toBeGreaterThan(1)
  await vi.waitFor(async () =>
    expect(Object.values(await storedSequences(storage))).toEqual([10, 11, 12, 13, 14, 15, 16, 17]),
  )

  // Host b leaves. Its shards resume elsewhere from their stored sessions; no shard identifies.
  const leaving = [...ran].filter(([, host]) => host === 'host-b').map(([shardId]) => shardId)
  expect(leaving.length).toBeGreaterThan(0)
  await hosts[1]?.close()
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() => expect(gateway.connections).toHaveLength(8 + leaving.length))
  const resumed = gateway.connections.slice(8)
  await vi.waitFor(() =>
    expect(resumed.map((c) => c.received[0]?.op)).toEqual(leaving.map(() => 6)),
  )
  expect(
    resumed.map((c) => (c.received[0]?.d as { seq?: number } | undefined)?.seq).sort(),
  ).toEqual(leaving.map((shardId) => 10 + Number(shardId)).sort())
  expect(identified(gateway)).toHaveLength(8)

  for (const host of hosts) await host?.close()
  await gateway.close()
  await storage.close()
})

it('says which servers a bot with settings is in, through joins, leaves, and a move to another host', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const [weavers = '', tailors = '', knitters = '', elsewhere = ''] = Array.from(
    { length: 4 },
    (_, at) => String(223456789012345678n + BigInt(at)),
  )
  // Past one page of Discord's list, which the asked-about servers end.
  gateway.servers.push(
    ...Array.from({ length: 250 }, (_, at) => String(100000000000000000n + BigInt(at))),
    weavers,
    tailors,
  )
  const settings = [{ name: 'greet', description: 'Greet people', settings: {} }]
  await storage.publishWorkflow({
    botId: BOT_ID,
    name: 'greeter',
    source: '',
    grants: { operations: [], families: [], hosts: [] },
    events: [],
    intents: 1,
    settings,
    actorId: ACTOR_ID,
  })
  await storage.setEnabledRevision(BOT_ID, 'greeter', 1, ACTOR_ID, new Date())
  const inServers = () => storage.botsWithSettingsIn([weavers, tailors, knitters, elsewhere])
  const inOnly = (...servers: ReadonlyArray<string>) => ({
    bots: [{ botId: BOT_ID, servers }],
    incomplete: false,
  })

  const before = startHost(storage, clock, gateway.discordFetch())
  await before.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await inServers()).toEqual(inOnly(weavers, tailors)))

  const say = (t: string, s: number, d: object, at = 0) =>
    gateway.connections[at]?.send({ op: 0, t, s, d })
  say('GUILD_CREATE', 2, { id: knitters })
  // An outage, which the bot stays in the server through, and a server it was removed from.
  say('GUILD_DELETE', 3, { id: weavers, unavailable: true })
  say('GUILD_DELETE', 4, { id: tailors })
  await vi.waitFor(async () => expect(await inServers()).toEqual(inOnly(weavers, knitters)))
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 4 }))

  // No host runs the shard: the answer says so instead of naming no server.
  await before.close()
  expect(await inServers()).toEqual({ bots: [], incomplete: true })

  // The next host resumes, so Discord never names the bot's servers on the Gateway. It lists them
  // late, after the shard heard the bot leave one and join another.
  gateway.servers.splice(-2, 2, weavers, knitters)
  let list = () => {}
  const listed = new Promise<void>((resolve) => (list = resolve))
  const discord = gateway.discordFetch()
  const after = startHost(
    storage,
    clock,
    async (input, init) => {
      const answer = await discord(input, init)
      await listed
      return answer
    },
    { self: 'host-b' },
  )
  await vi.waitFor(() => expect(gateway.connections[1]?.received[0]?.op).toBe(6))
  say('GUILD_DELETE', 5, { id: weavers }, 1)
  say('GUILD_CREATE', 6, { id: tailors }, 1)
  say('RESUMED', 7, {}, 1)
  await gateway.connections[1]?.delivered()
  expect((await inServers()).incomplete).toBe(true)
  list()
  await vi.waitFor(async () => expect(await inServers()).toEqual(inOnly(tailors, knitters)))

  await after.close()
  await gateway.close()
  await storage.close()
}, 20_000)

it('moves shards to a joining host, stopping each on its old host before it resumes', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const discordFetch = gateway.discordFetch({ shards: 4, maxConcurrency: 4 })
  const first = startHost(storage, clock, discordFetch, { self: 'host-a' })
  await hostsLive(storage, clock, 1)
  await first.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toHaveLength(4))

  const joining = startHost(storage, clock, discordFetch, { self: 'host-b' })
  await hostsLive(storage, clock, 2)
  const moving = [0, 1, 2, 3].filter(
    (id) => shardOwner(['host-a', 'host-b'], BOT_ID, id) === 'host-b',
  )
  expect(moving.length).toBeGreaterThan(0)
  const old = moving.map((shardId) => shardConnection(gateway, shardId))
  // Host a hands them over on its next pass, and host b resumes them by its pass after that.
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() => expect(old.map((c) => c?.closeCode)).toEqual(moving.map(() => 4000)))
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() => expect(gateway.connections).toHaveLength(4 + moving.length))
  await vi.waitFor(() =>
    expect(gateway.connections.slice(4).map((c) => c.received[0]?.op)).toEqual(moving.map(() => 6)),
  )
  expect(identified(gateway)).toHaveLength(4)

  await first.close()
  await joining.close()
  await gateway.close()
  await storage.close()
})

it('stops the shards of a host that cannot renew its leases before another host takes them', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const discordFetch = gateway.discordFetch({ shards: 4, maxConcurrency: 4 })
  let reachable = true
  const refused = () => Promise.reject(new Error('Connection refused'))
  const a = watchRenewals(storage)
  // Cut off, host a can neither renew a lease nor claim one back, even in a pass already past its
  // renewal.
  const unreliable: Storage = {
    ...a.storage,
    checkIn: (...args) => (reachable ? a.storage.checkIn(...args) : refused()),
    renewLeases: (...args) => (reachable ? a.storage.renewLeases(...args) : refused()),
    claimLease: (...args) => (reachable ? a.storage.claimLease(...args) : refused()),
  }
  const log = vi.fn()
  const b = watchRenewals(storage)
  const hosts = [
    createBotRuntimes({
      vault: createTokenVault(KEY, unreliable),
      storage: unreliable,
      clock,
      log,
      self: 'host-a',
      discordFetch,
    }),
    createBotRuntimes({
      vault: createTokenVault(KEY, b.storage),
      storage: b.storage,
      clock,
      log: () => {},
      self: 'host-b',
      discordFetch,
    }),
  ]
  await hostsLive(storage, clock, 2)
  await hosts[0]?.use(BOT_ID, 'private-token-a')
  clock.advance(TURN_MS)
  await vi.waitFor(() => expect(identified(gateway)).toHaveLength(4))
  // Both hosts hear that the first pass renewed their leases, which the second would else outlast.
  const firstPass = clock.date() - TURN_MS + RECONCILE_MS
  await a.renewed(firstPass)
  await b.renewed(firstPass)
  // On to the second pass.
  clock.advance(2 * RECONCILE_MS - TURN_MS)
  // That pass renewed every shard's lease, even one queued behind a pass storage's feed started.
  const renewedUntil = clock.date() + LEASE_TTL_MS
  await vi.waitFor(async () =>
    expect(await storage.liveLeases('shard:', renewedUntil - 1)).toHaveLength(4),
  )
  const stranded = [0, 1, 2, 3].filter(
    (id) => shardOwner(['host-a', 'host-b'], BOT_ID, id) === 'host-a',
  )

  expect(stranded.length).toBeGreaterThan(0)

  // Both hosts hear storage's answer before host a is cut off, and host b keeps its own leases
  // through every step.
  await a.renewed(clock.date())
  await b.renewed(clock.date())

  // Host a loses storage. It stops relying on its leases five seconds before they expire.
  reachable = false
  clock.advance(RECONCILE_MS)
  await b.renewed(clock.date())
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() =>
    expect(stranded.map((id) => shardConnection(gateway, id)?.closeCode)).toEqual(
      stranded.map(() => 4000),
    ),
  )
  expect(log).toHaveBeenCalledWith(expect.stringContaining('could not renew its lease in time'))
  await b.renewed(clock.date())
  expect(gateway.connections).toHaveLength(4)

  // Only once they expire does host b take the shards, resuming each.
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() => expect(gateway.connections).toHaveLength(4 + stranded.length))
  await vi.waitFor(() =>
    expect(gateway.connections.slice(4).map((c) => c.received[0]?.op)).toEqual(
      stranded.map(() => 6),
    ),
  )

  reachable = true
  for (const host of hosts) await host.close()
  await gateway.close()
  await storage.close()
})

it("serves a bot's REST traffic from one process at a time", async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway()
  const clock = manualClock()
  const before = startHost(storage, clock, gateway.discordFetch(), { self: 'host-a' })
  // A host still on the old list, and one on the new list that also thinks it owns the bot.
  const after = startHost(storage, clock, gateway.discordFetch(), { self: 'host-b' })

  expect(await before.own(BOT_ID)).toBe(true)
  expect(await after.own(BOT_ID)).toBe(false)
  await before.close()
  expect(await after.own(BOT_ID)).toBe(true)

  await after.close()
  await gateway.close()
  await storage.close()
})

it('paces Identifies in one concurrency bucket across hosts, and splits the budget', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  // Two hosts that each take their share leave half of the 8 Identifies remaining: 4 in all.
  const discordFetch = gateway.discordFetch({ shards: 8, maxConcurrency: 1, remaining: 8 })
  let claiming = 0
  let claimed = 0
  const turns: Storage = {
    ...storage,
    claimLease: async (...args) => {
      if (!args[0].startsWith('identify:')) return storage.claimLease(...args)
      claiming += 1
      try {
        return await storage.claimLease(...args)
      } finally {
        claiming -= 1
        claimed += 1
      }
    },
  }
  /**
   * Resolves once the hosts can send no Identify until the clock moves: no claim on a turn is
   * waiting on storage, no shard is still opening its socket, and every shard has handled what
   * the fake Gateway sent it, so shards with a turn have sent their Identify and the rest wait on
   * the clock. A socket that opens during the check retries it, so a late Hello's claim can't
   * slip past it.
   */
  const idle = () =>
    vi.waitFor(async () => {
      const before = claimed
      const sockets = gateway.connections.length
      await Promise.all(gateway.connections.map((connection) => connection.delivered()))
      expect(gateway.connections.length).toBe(sockets)
      expect(claiming).toBe(0)
      expect(claimed).toBe(before)
    })
  const hosts = ['host-a', 'host-b'].map((self) =>
    startHost(turns, clock, discordFetch, { self, hostCount: 2 }),
  )
  await hostsLive(storage, clock, 2)
  const owners = [0, 1, 2, 3, 4, 5, 6, 7].map((id) => shardOwner(['host-a', 'host-b'], BOT_ID, id))
  expect(owners.filter((host) => host === 'host-a').length).toBeGreaterThanOrEqual(2)
  expect(owners.filter((host) => host === 'host-b').length).toBeGreaterThanOrEqual(2)

  await hosts[0]?.use(BOT_ID, 'private-token-a')
  // One Identify a turn, whichever host sends it.
  for (const count of [1, 2, 3, 4]) {
    await vi.waitFor(() => expect(identified(gateway)).toHaveLength(count))
    await idle()
    expect(identified(gateway)).toHaveLength(count)
    clock.advance(TURN_MS)
  }
  clock.advance(HOUR)
  await idle()
  expect(identified(gateway)).toHaveLength(4)

  for (const host of hosts) await host?.close()
  await gateway.close()
  await storage.close()
})

it('leaves a bot offline that was let go while Discord was asked how to shard it', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const vault = createTokenVault(KEY, storage)
  await vault.store(BOT_ID, 'private-token-a')
  let answers: Array<(response: Response) => void> = []
  const bots = startHost(storage, clock, () => new Promise((resolve) => answers.push(resolve)))
  const by = { actorId: ACTOR_ID, via: 'dashboard' } as const

  // Discord fails, and the bot is let go before the host tries again.
  await storage.holdBot(BOT_ID, by)
  await vi.waitFor(() => expect(answers).toHaveLength(1))
  answers[0]?.(new Response(null, { status: 503 }))
  await new Promise((resolve) => setTimeout(resolve, 100))
  await storage.releaseBot(BOT_ID, by)
  clock.advance(60_000)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(answers).toHaveLength(1)

  // Kept online again, it is let go before Discord answers.
  answers = []
  await storage.holdBot(BOT_ID, by)
  await vi.waitFor(() => expect(answers).toHaveLength(1))
  await storage.releaseBot(BOT_ID, by)
  answers[0]?.(await gateway.discordFetch()(`${DISCORD_API_URL}/gateway/bot`))
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect((await vault.load(BOT_ID))?.online).toBeUndefined()

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps a bot with enabled workflows online from its stored token until they are disabled', async () => {
  const storage = await inMemoryStorage()
  // Heartbeats are proven in the shard suite; keep them out of this window.
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  // Stored by an earlier agent call, before a restart.
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-token-a')
  const bots = startHost(storage, clock, gateway.discordFetch(), { leaseTtlMs: 1000 * HOUR })

  // Startup holds bots with enabled workflows.
  await enableWorkflow(storage, 'replies', 512)
  await bots.hold(BOT_ID, 512)
  await vi.waitFor(() =>
    expect(gateway.connections[0]?.received[0]).toMatchObject({
      op: 2,
      d: { token: 'private-token-a', intents: 512 | VOICE_INTENTS },
    }),
  )
  clock.advance(2 * IDLE_TIMEOUT_MS)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(gateway.connections[0]?.closeCode).toBeUndefined()

  // Nothing needs Message events any more, so the bot stops receiving them.
  await storage.setEnabledRevision(BOT_ID, 'replies', null, ACTOR_ID, new Date())
  await bots.hold(BOT_ID, undefined)
  clock.advance(TURN_MS)
  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toMatchObject({
      op: 2,
      d: { intents: VOICE_INTENTS },
    }),
  )
  clock.advance(IDLE_TIMEOUT_MS - HOUR)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(gateway.connections[1]?.closeCode).toBeUndefined()
  clock.advance(HOUR)
  await vi.waitFor(() => expect(gateway.connections[1]?.closeCode).toBe(1000))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it("tries again once its workflows change after Discord refused a bot's intents", async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-token-a')
  const bots = startHost(storage, clock, gateway.discordFetch())
  await enableWorkflow(storage, 'content', 1 << 15)
  await bots.hold(BOT_ID, 1 << 15)
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))

  // Message Content is off in the Developer Portal.
  gateway.connections[0]?.close(4014)
  await vi.waitFor(async () => expect((await storage.loadBot(BOT_ID))?.rejectedCode).toBe(4014))
  // An agent call alone doesn't bring it back with the same intents.
  await bots.use(BOT_ID, 'private-token-a')
  // The workflow that needed it was disabled, and one needing less enabled.
  await storage.setEnabledRevision(BOT_ID, 'content', null, ACTOR_ID, new Date())
  await enableWorkflow(storage, 'guilds', 1)
  await bots.hold(BOT_ID, 1)
  // It waits out the turn of the last Identify.
  clock.advance(TURN_MS)

  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toMatchObject({
      op: 2,
      d: { intents: 1 | VOICE_INTENTS },
    }),
  )
  expect(gateway.connections).toHaveLength(2)
  await bots.close()
  await gateway.close()
  await storage.close()
})

it('sets a presence on every shard of the bot, on every host', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const discordFetch = gateway.discordFetch({ shards: 4, maxConcurrency: 4 })
  const hosts = ['host-a', 'host-b'].map((self) =>
    startHost(storage, clock, discordFetch, { self }),
  )
  await hostsLive(storage, clock, 2)
  await hosts[0]?.use(BOT_ID, 'private-token-a')
  clock.advance(TURN_MS)
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/4', '1/4', '2/4', '3/4']))

  const idle = { since: null, activities: [], status: 'idle', afk: false }
  await hosts[0]?.updatePresence(BOT_ID, idle)
  // Host b's shards take it up on its next pass.
  clock.advance(RECONCILE_MS)
  for (const shardId of [0, 1, 2, 3]) {
    await vi.waitFor(() =>
      expect(shardConnection(gateway, shardId)?.received).toContainEqual({ op: 3, d: idle }),
    )
  }
  for (const host of hosts) await host?.close()
  await gateway.close()
  await storage.close()
})

it('holds a presence for a shard still waiting to identify, which Discord would close over it', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  // One Identify a turn: the second shard waits, connected, for its own.
  const bots = startHost(storage, clock, gateway.discordFetch({ shards: 2, maxConcurrency: 1 }))
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections).toHaveLength(2))
  await vi.waitFor(() => expect(identified(gateway)).toHaveLength(1))
  const waiting = gateway.connections.find((c) => !c.received.some((p) => p.op === 2))

  const idle = { since: null, activities: [], status: 'idle', afk: false }
  await bots.updatePresence(BOT_ID, idle)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(waiting?.received.map((p) => p.op)).not.toContain(3)

  clock.advance(TURN_MS)
  await vi.waitFor(() =>
    expect(waiting?.received.find((p) => p.op === 2)).toMatchObject({ d: { presence: idle } }),
  )
  await bots.close()
  await gateway.close()
  await storage.close()
})

it('skips an Identify turn whose claim answered too late to keep it', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  let slow = true
  const bots = startHost(
    {
      ...storage,
      // Storage takes two seconds to grant the first turn, which ends four seconds later.
      claimLease: async (name, ...rest) => {
        if (name.startsWith('identify:') && slow) {
          slow = false
          clock.stall(2_000)
        }
        return storage.claimLease(name, ...rest)
      },
    },
    clock,
    gateway.discordFetch(),
  )

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections).toHaveLength(1))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(identified(gateway)).toEqual([])
  // The skipped turn ends six seconds after it was claimed, and the next is taken at once.
  clock.advance(TURN_MS - 2_000)
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps a replacement token online when an old shard reports the old one rejected', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const bots = startHost(storage, clock, gateway.discordFetch())
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  // The token was reset and the new one stored before the old shard hears it is gone.
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-token-b')
  gateway.connections[0]?.close(4004)
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4004))
  await new Promise((resolve) => setTimeout(resolve, 100))

  expect((await storage.loadBot(BOT_ID))?.rejectedCode).toBeNull()
  await bots.close()
  await gateway.close()
  await storage.close()
})

it('identifies afresh instead of resuming a session identified with other intents', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const before = startHost(storage, clock, gateway.discordFetch())
  await before.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))
  // Its host dies right after a workflow needing more intents is enabled.
  await before.close()
  await enableWorkflow(storage, 'replies', 512)

  const after = startHost(storage, clock, gateway.discordFetch())
  clock.advance(TURN_MS)
  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toMatchObject({
      op: 2,
      d: { intents: 512 | VOICE_INTENTS },
    }),
  )
  await after.close()
  await gateway.close()
  await storage.close()
})

it('lets a bot go idle once its last workflow is disabled, even if no host released it', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  let onRead = () => {}
  const watched: Storage = {
    ...storage,
    checkIn: async (...args) => {
      const heard = onRead
      const found = await storage.checkIn(...args)
      heard()
      return found
    },
  }
  const bots = startHost(watched, clock, gateway.discordFetch(), { leaseTtlMs: 1000 * HOUR })
  await bots.use(BOT_ID, 'private-token-a')
  await enableWorkflow(storage, 'replies', 0)
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  // The owner died between disabling the workflow and releasing the bot.
  await storage.setEnabledRevision(BOT_ID, 'replies', null, ACTOR_ID, new Date())
  // A pass that read the workflow as enabled, and finished after the clock moved on, would keep the
  // bot online from then. Passes take turns, so none is left once a later one has read the bots.
  const read = new Promise<void>((resolve) => {
    onRead = resolve
  })
  clock.advance(RECONCILE_MS)
  await read
  clock.advance(IDLE_TIMEOUT_MS)
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(1000))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps a bot online through a pass between disabling its last workflow and releasing it', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-token-a')
  const bots = startHost(storage, clock, gateway.discordFetch(), { leaseTtlMs: 1000 * HOUR })
  await enableWorkflow(storage, 'replies', 512)
  await bots.hold(BOT_ID, 512)
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))
  // Held for two days without an agent call.
  clock.advance(2 * IDLE_TIMEOUT_MS)
  await vi.waitFor(async () =>
    expect((await storage.loadBot(BOT_ID))?.online?.until).toBeGreaterThan(clock.date()),
  )

  // A pass reads the disabled workflow before the workflow host releases the bot: its shard
  // drops Message events and reconnects, rather than going offline.
  await storage.setEnabledRevision(BOT_ID, 'replies', null, ACTOR_ID, new Date())
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))
  clock.advance(TURN_MS)
  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toMatchObject({
      op: 2,
      d: { intents: VOICE_INTENTS },
    }),
  )
  await bots.hold(BOT_ID, undefined)

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps renewing its leases while Discord takes its time over a new token', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  let hang = false
  // Discord's answer for the new token never comes.
  const discordFetch: typeof fetch = (input, init) =>
    hang ? new Promise(() => {}) : gateway.discordFetch()(input, init)
  const { storage: watched, renewed } = watchRenewals(storage)
  const bots = startHost(watched, clock, discordFetch, { leaseTtlMs: undefined })
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  hang = true
  void bots.use(BOT_ID, 'private-token-b')
  // Every pass renews, though Discord never answers: twice the leases' lifetime goes by.
  for (let pass = 0; pass < 6; pass += 1) {
    clock.advance(RECONCILE_MS)
    await renewed(clock.date())
  }
  // The old token's shard ended on a pass, rather than lapsing with its lease.
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(1000))
  expect(await storage.liveLeases('host:', clock.date())).toEqual(['host:host-a'])

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps the REST lease of a bot its list gives it, once the previous holder lets go', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const before = startHost(storage, clock, gateway.discordFetch(), { self: 'host-a' })
  // Host b's list makes it the owner, but host a still serves the bot.
  const after = startHost(storage, clock, gateway.discordFetch(), { self: 'host-b' })
  expect(await before.own(BOT_ID)).toBe(true)
  await before.use(BOT_ID, 'private-token-a')
  clock.advance(RECONCILE_MS)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(after.serves(BOT_ID)).toBe(false)

  // No agent call needed: host b's next pass takes the bot, so its schedules can run there.
  await before.close()
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() => expect(after.serves(BOT_ID)).toBe(true))

  await after.close()
  await gateway.close()
  await storage.close()
})

it('leaves the next host’s sessions alone when Discord answers after this host closed', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  let answer = (_: Response) => {}
  const late: typeof fetch = () =>
    new Promise((resolve) => {
      answer = resolve
    })
  const before = startHost(storage, clock, late, { self: 'host-a' })
  void before.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storage.loadBot(BOT_ID)).toBeDefined())
  await before.close()

  // The next host brings the bot online, and its shard saves a session.
  const after = startHost(storage, clock, gateway.discordFetch(), { self: 'host-b' })
  await after.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))

  answer(await gateway.discordFetch()(`${DISCORD_API_URL}/gateway/bot`))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await storedSequences(storage)).toEqual({ 0: 1 })

  await after.close()
  await gateway.close()
  await storage.close()
})

it('identifies shards a pass started before the call that brought the bot online finished', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let asked = 0
  // The bot is online in storage before the call hears so, and by then a pass started its shard,
  // which asks Discord for the limits itself. Discord never answers it.
  const slow: Storage = {
    ...storage,
    setBotOnline: async (...args) => {
      const started = await storage.setBotOnline(...args)
      await vi.waitFor(() => expect(asked).toBe(2))
      return started
    },
  }
  const discordFetch = gateway.discordFetch()
  const bots = startHost(slow, clock, (input, init) => {
    if (String(input).endsWith('/gateway/bot')) asked += 1
    return asked === 2 ? new Promise<never>(() => {}) : discordFetch(input, init)
  })

  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('makes one storage request a pass while nothing changes', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const calls: string[] = []
  const counted = Object.fromEntries(
    Object.entries(storage).map(([name, call]) => [
      name,
      (...args: unknown[]) => {
        calls.push(name)
        return (call as (...args: unknown[]) => unknown)(...args)
      },
    ]),
  ) as unknown as Storage
  const watched = watchRenewals(counted)
  const bots = startHost(watched.storage, clock, gateway.discordFetch())
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))
  // The first pass after the bot came online may still have leases to claim.
  clock.advance(RECONCILE_MS)
  await watched.renewed(clock.date())
  await new Promise((resolve) => setTimeout(resolve, 100))

  calls.length = 0
  for (let pass = 0; pass < 3; pass += 1) {
    clock.advance(RECONCILE_MS)
    await watched.renewed(clock.date())
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  expect(calls).toEqual(['checkIn', 'checkIn', 'checkIn'])

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('names the token its shards start with, even one stored during the pass', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const vault = createTokenVault(KEY, storage)
  const online = (token: string) =>
    vault.setOnline(BOT_ID, token, { shardCount: 1, gatewayUrl: gateway.url, until: HOUR })
  await vault.store(BOT_ID, 'private-token-a')
  await online('private-token-a')
  // Another host resets the token, and brings the bot back, while this host's pass is under way.
  let reset = true
  const racing: Storage = {
    ...storage,
    checkIn: async (...args) => {
      const found = await storage.checkIn(...args)
      if (reset) {
        reset = false
        await vault.store(BOT_ID, 'private-token-b')
        await online('private-token-b')
      }
      return found
    },
  }
  const bots = startHost(racing, clock, gateway.discordFetch())

  await vi.waitFor(() =>
    expect(gateway.connections[0]?.received[0]).toMatchObject({
      op: 2,
      d: { token: 'private-token-b' },
    }),
  )
  expect(bots.tokenOf(BOT_ID)).toBe('private-token-b')

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('gives a bot its new shard count once storage answers', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let shards = 1
  let failures = 1
  const flaky: Storage = {
    ...storage,
    reshardBot: (...args) => {
      if (failures === 0) return storage.reshardBot(...args)
      failures -= 1
      return Promise.reject(new Error('Connection terminated unexpectedly'))
    },
  }
  const log = vi.fn()
  const bots = startHost(
    flaky,
    clock,
    (input, init) => gateway.discordFetch({ shards, maxConcurrency: 2 })(input, init),
    { log },
  )
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))

  // Sharding required.
  shards = 2
  gateway.connections[0]?.close(4011)
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringContaining('terminated unexpectedly')),
  )
  clock.advance(60_000)

  await vi.waitFor(() => {
    clock.advance(1_000)
    expect(identified(gateway)).toEqual(['0/1', '0/2', '1/2'])
  })

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('starts a bot’s shards while another bot’s session write is slow', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const vault = createTokenVault(KEY, storage)
  let slow: Promise<void> | undefined
  let waiting = 0
  const bots = startHost(storage, clock, gateway.discordFetch(), {
    vault: {
      ...vault,
      storeSession: async (botId, ...rest) => {
        if (botId === BOT_ID && slow !== undefined) {
          waiting += 1
          await slow
        }
        return vault.storeSession(botId, ...rest)
      },
    },
  })
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))
  let answer = () => {}
  slow = new Promise((resolve) => {
    answer = resolve
  })
  gateway.connections[0]?.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: {} })
  await vi.waitFor(() => expect(waiting).toBe(1))

  await bots.use(OTHER_BOT_ID, 'private-token-other')
  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toMatchObject({
      op: 2,
      d: { token: 'private-token-other' },
    }),
  )

  answer()
  await bots.close()
  await gateway.close()
  await storage.close()
})

it('keeps its other bots online while a departing shard waits on a slow session write', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const vault = createTokenVault(KEY, storage)
  let answer = () => {}
  const slow = new Promise<void>((resolve) => {
    answer = resolve
  })
  let waiting = false
  const { storage: watched, renewed } = watchRenewals(storage)
  const bots = startHost(watched, clock, gateway.discordFetch(), {
    leaseTtlMs: undefined,
    vault: {
      ...vault,
      clearSession: async (...args) => {
        waiting = true
        await slow
        return vault.clearSession(...args)
      },
    },
  })
  const shardLeases = () => storage.liveLeases('shard:', clock.date())
  await bots.use(OTHER_BOT_ID, 'private-token-other')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1']))
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(identified(gateway)).toEqual(['0/1', '0/1']))

  // Its shard ends, and the pass that ends it waits on the write.
  await storage.setBotOffline(BOT_ID, null)
  await vi.waitFor(() => expect(waiting).toBe(true))
  // Twice the leases' lifetime goes by.
  for (let beat = 0; beat < 6; beat += 1) {
    clock.advance(RECONCILE_MS)
    await renewed(clock.date())
  }
  expect(gateway.connections[0]?.closeCode).toBeUndefined()
  // The departing shard keeps its lease until its write lands.
  expect(await shardLeases()).toEqual([`shard:${BOT_ID}:0`, `shard:${OTHER_BOT_ID}:0`])
  answer()
  await vi.waitFor(async () => expect(await shardLeases()).toEqual([`shard:${OTHER_BOT_ID}:0`]))

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('takes a shard back from the session its last owner saved, not a write that failed before', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const vault = createTokenVault(KEY, storage)
  const lease = `shard:${BOT_ID}:0`
  let failSave = false
  let handOver = false
  const bots = startHost(
    {
      ...storage,
      checkIn: async (fences, ...rest) => {
        if (!handOver) return storage.checkIn(fences, ...rest)
        handOver = false
        // Another host takes the shard, resumes it, and saves a newer sequence, then lets go.
        const found = await storage.checkIn(
          fences.filter((fence) => fence.lease !== lease),
          ...rest,
        )
        const ours = fences.find((fence) => fence.lease === lease)
        if (ours !== undefined) await storage.releaseLease(ours)
        const { hold } = await storage.claimLease(lease, 'host-b', clock.date(), HOUR)
        const [bot] = await vault.loadOnline()
        const session = bot?.sessions.get(0)
        if (session === undefined) throw new Error('no stored session')
        await vault.storeSession(BOT_ID, 0, { ...session, sequence: 9 }, { lease, hold })
        await storage.releaseLease({ lease, hold })
        return found
      },
    },
    clock,
    gateway.discordFetch(),
    {
      vault: {
        ...vault,
        storeSession: async (...args) => {
          if (!failSave) return vault.storeSession(...args)
          failSave = false
          throw new Error('Connection terminated unexpectedly')
        },
      },
    },
  )
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))
  // Saving sequence 2 fails, and waits a minute to retry.
  failSave = true
  gateway.connections[0]?.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: {} })
  await vi.waitFor(() => expect(failSave).toBe(false))

  handOver = true
  clock.advance(RECONCILE_MS)

  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 6, d: { seq: 9 } }),
  )

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('gives a bot its new shard count once, however many hosts Discord refused shards on', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let shards = 4
  const discordFetch: typeof fetch = (input, init) =>
    gateway.discordFetch({ shards, maxConcurrency: 4 })(input, init)
  const hosts = ['host-a', 'host-b']
  const a = startHost(storage, clock, discordFetch, { self: 'host-a' })
  const b = startHost(storage, clock, discordFetch, { self: 'host-b' })
  await hostsLive(storage, clock, 2)
  await a.use(BOT_ID, 'private-token-a')
  clock.advance(TURN_MS)
  await vi.waitFor(() => expect(identified(gateway)).toHaveLength(4))
  const onA = [0, 1, 2, 3].find((id) => shardOwner(hosts, BOT_ID, id) === 'host-a')
  const onB = [0, 1, 2, 3].find((id) => shardOwner(hosts, BOT_ID, id) === 'host-b')
  if (onA === undefined || onB === undefined) throw new Error('the shards did not spread')

  // Sharding required, on one shard of each host. The other two still run as before.
  shards = 8
  shardConnection(gateway, onB)?.close(4011)
  shardConnection(gateway, onA)?.close(4011)

  // Every shard of the new count identifies, once.
  const fresh = [0, 1, 2, 3, 4, 5, 6, 7].map((id) => `${id}/8`)
  await vi.waitFor(() => {
    clock.advance(1_000)
    expect(identified(gateway).filter((shard) => shard.endsWith('/8'))).toEqual(fresh)
  })
  // None of the old count's is left.
  await vi.waitFor(() =>
    expect(gateway.connections.filter((c) => c.closeCode === undefined)).toHaveLength(8),
  )

  await a.close()
  await b.close()
  await gateway.close()
  await storage.close()
})

it('retries no session write that fails after the host took its shard back', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  const vault = createTokenVault(KEY, storage)
  const lease = `shard:${BOT_ID}:0`
  let failing: { readonly fail: () => void } | undefined
  let holdSave = false
  let handOver = false
  const bots = startHost(
    {
      ...storage,
      checkIn: async (fences, ...rest) => {
        if (!handOver) return storage.checkIn(fences, ...rest)
        handOver = false
        // Another host takes the shard, resumes it, and saves a newer sequence, then lets go.
        const found = await storage.checkIn(
          fences.filter((fence) => fence.lease !== lease),
          ...rest,
        )
        const ours = fences.find((fence) => fence.lease === lease)
        if (ours !== undefined) await storage.releaseLease(ours)
        const { hold } = await storage.claimLease(lease, 'host-b', clock.date(), HOUR)
        const [bot] = await vault.loadOnline()
        const session = bot?.sessions.get(0)
        if (session === undefined) throw new Error('no stored session')
        await vault.storeSession(BOT_ID, 0, { ...session, sequence: 9 }, { lease, hold })
        await storage.releaseLease({ lease, hold })
        return found
      },
    },
    clock,
    gateway.discordFetch(),
    {
      vault: {
        ...vault,
        storeSession: (...args) => {
          if (!holdSave) return vault.storeSession(...args)
          holdSave = false
          // Storage takes its time over this write, then drops the connection.
          return new Promise((_, reject) => {
            failing = { fail: () => reject(new Error('Connection terminated unexpectedly')) }
          })
        },
      },
    },
  )
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(async () => expect(await storedSequences(storage)).toEqual({ 0: 1 }))
  holdSave = true
  gateway.connections[0]?.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: {} })
  await vi.waitFor(() => expect(failing).toBeDefined())

  // The shard moves away and back while the write of sequence 2 is still out, then it fails.
  handOver = true
  clock.advance(RECONCILE_MS)
  await vi.waitFor(() => expect(handOver).toBe(false))
  await new Promise((resolve) => setTimeout(resolve, 100))
  failing?.fail()

  await vi.waitFor(() =>
    expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 6, d: { seq: 9 } }),
  )

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('takes a bot Discord rejected the token of offline, even if its workflows changed since', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let paused: Promise<void> | undefined
  let resume = () => {}
  const bots = startHost(
    {
      ...storage,
      checkIn: async (...args) => {
        await paused
        return storage.checkIn(...args)
      },
    },
    clock,
    gateway.discordFetch(),
  )
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))

  // The token is reset, and a workflow is enabled before the next pass.
  paused = new Promise((resolve) => {
    resume = resolve
  })
  gateway.connections[0]?.close(4004)
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4004))
  await enableWorkflow(storage, 'greeter', 512)
  paused = undefined
  resume()
  clock.advance(RECONCILE_MS)

  await vi.waitFor(async () => expect((await storage.loadBot(BOT_ID))?.rejectedCode).toBe(4004))
  expect((await storage.loadBot(BOT_ID))?.online).toBeUndefined()

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('leaves a bot online whose intents Discord refused after its workflows changed them', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock()
  let paused: Promise<void> | undefined
  let resume = () => {}
  let offlineCalls = 0
  const bots = startHost(
    {
      ...storage,
      checkIn: async (...args) => {
        await paused
        return storage.checkIn(...args)
      },
      setBotOffline: async (...args) => {
        const changed = await storage.setBotOffline(...args)
        offlineCalls += 1
        return changed
      },
    },
    clock,
    gateway.discordFetch(),
  )
  // `GUILD_MEMBERS`, privileged.
  await enableWorkflow(storage, 'members', 2)
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() =>
    expect(gateway.connections[0]?.received[0]).toMatchObject({ op: 2, d: { intents: 131 } }),
  )

  // The workflows change, and Discord refuses the old intents while the pass for that runs.
  paused = new Promise((resolve) => {
    resume = resolve
  })
  await enableWorkflow(storage, 'messages', 512)
  clock.advance(RECONCILE_MS)
  await new Promise((resolve) => setTimeout(resolve, 100))
  gateway.connections[0]?.close(4014)
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4014))
  await new Promise((resolve) => setTimeout(resolve, 100))
  paused = undefined
  resume()

  await vi.waitFor(() => expect(offlineCalls).toBe(1))
  expect(await storage.loadBot(BOT_ID)).toMatchObject({ rejectedCode: null, online: {} })

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('brings a bot online for an agent call central recorded, once Discord accepts its token', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway()
  const clock = manualClock()
  const log = vi.fn()
  const handoff = createHandoff('test-bot-host-secret-0123456789abcdef')
  const fetchAs = gateway.discordFetch()
  // Discord knows the bot by its real token alone.
  const discordFetch: typeof fetch = async (input, init) => {
    if (!String(input).endsWith('/users/@me')) return fetchAs(input, init)
    const known = new Headers(init?.headers).get('authorization') === 'Bot private-token-a'
    return known ? Response.json({ id: BOT_ID, bot: true }) : new Response(null, { status: 401 })
  }
  const bots = startHost(storage, clock, discordFetch, { handoff, log })
  const call = (token: string) =>
    storage.useBot(BOT_ID, tokenMark(token), handoff.seal(BOT_ID, token), IDLE_TIMEOUT_MS)

  // A token Discord refuses is never stored, so it can't take the bot from its real token.
  await call('forged-token')
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Discord refused the token')),
  )
  expect(await storage.loadBot(BOT_ID)).toBeUndefined()

  // Storage announces the call, so no pass is due before the bot identifies.
  await call('private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]).toMatchObject({ op: 2 }))
  expect(await storage.loadBot(BOT_ID)).toMatchObject({ tokenMark: tokenMark('private-token-a') })

  await bots.close()
  await gateway.close()
  await storage.close()
})

it.each([
  ['its host stops while it asks Discord about it', { hostStops: true }],
  ['storage fails to save it', { hostStops: false }],
])('stores a token brought to the dashboard, though %s', async (_, { hostStops }) => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const handoff = createHandoff('test-bot-host-secret-0123456789abcdef')
  const fetchAs = gateway.discordFetch()
  const discordFetch: typeof fetch = async (input, init) =>
    String(input).endsWith('/users/@me')
      ? Response.json({ id: BOT_ID, bot: true })
      : fetchAs(input, init)
  const asked = vi.fn(() => new Promise<Response>(() => {}))
  const save = vi.fn(storage.storeSealedToken)
  const log = vi.fn()
  if (!hostStops) save.mockRejectedValueOnce(new Error('D1 is overloaded'))
  const first = startHost(
    { ...storage, storeSealedToken: save },
    clock,
    hostStops ? asked : discordFetch,
    { handoff, log },
  )
  const sealed = handoff.seal(BOT_ID, 'private-token-a')
  await storage.useBot(BOT_ID, tokenMark('private-token-a'), sealed, IDLE_TIMEOUT_MS, true)
  await (hostStops
    ? vi.waitFor(() => expect(asked).toHaveBeenCalled())
    : vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(expect.stringContaining("the token wasn't stored")),
      ))
  if (hostStops) await first.close()
  const last = hostStops
    ? startHost(storage, clock, discordFetch, { handoff, self: 'host-b' })
    : first
  expect(await storage.loadBot(BOT_ID)).toBeUndefined()

  clock.advance(65_000)
  await vi.waitFor(async () =>
    expect(await storage.loadBot(BOT_ID)).toMatchObject({
      tokenMark: tokenMark('private-token-a'),
    }),
  )

  await last.close()
  await gateway.close()
  await storage.close()
})

it('brings a bot online once storage alone records a workflow that holds it', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-token-a')
  const bots = startHost(storage, clock, gateway.discordFetch(), { leaseTtlMs: 1000 * HOUR })

  // No host hears of it but through storage.
  await enableWorkflow(storage, 'replies', 512)
  await vi.waitFor(() =>
    expect(gateway.connections[0]?.received[0]).toMatchObject({
      op: 2,
      d: { token: 'private-token-a', intents: 512 | VOICE_INTENTS },
    }),
  )

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('brings an idle bot online on its stored token once an agent acts as it without one', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-token-a')
  const bots = startHost(storage, manualClock(), gateway.discordFetch())

  await storage.useGrantedBot('grant', ACTOR_ID, BOT_ID, IDLE_TIMEOUT_MS)
  await vi.waitFor(() =>
    expect(gateway.connections[0]?.received[0]).toMatchObject({
      op: 2,
      d: { token: 'private-token-a' },
    }),
  )

  await bots.close()
  await gateway.close()
  await storage.close()
})

it.each([
  [
    'an agent acting as it',
    (storage: Storage) => storage.useGrantedBot('grant', ACTOR_ID, BOT_ID, IDLE_TIMEOUT_MS),
  ],
  [
    'someone keeping it online',
    (storage: Storage) => storage.holdBot(BOT_ID, { actorId: ACTOR_ID, via: 'dashboard' }),
  ],
])('brings a bot online for %s, though a call with a forged token follows', async (_, ask) => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-token-a')
  const handoff = createHandoff('test-bot-host-secret-0123456789abcdef')
  await ask(storage)
  const forged = handoff.seal(BOT_ID, 'forged-token')
  await storage.useBot(BOT_ID, tokenMark('forged-token'), forged, IDLE_TIMEOUT_MS)

  const fetchAs = gateway.discordFetch()
  const discordFetch: typeof fetch = async (input, init) =>
    String(input).endsWith('/users/@me')
      ? new Response(null, { status: 401 })
      : fetchAs(input, init)
  const bots = startHost(storage, manualClock(), discordFetch, { handoff })
  await vi.waitFor(() =>
    expect(gateway.connections[0]?.received[0]).toMatchObject({
      op: 2,
      d: { token: 'private-token-a' },
    }),
  )

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('marks a token stored before tokens had marks, leaving its bot online as it was', async () => {
  const storage = await inMemoryStorage()
  const gateway = await fakeGateway(1000 * HOUR)
  const clock = manualClock()
  const bots = startHost(storage, clock, gateway.discordFetch())
  await bots.use(BOT_ID, 'private-token-a')
  await vi.waitFor(() => expect(gateway.connections[0]?.received[0]).toMatchObject({ op: 2 }))
  const idle = { since: null, activities: [], status: 'idle', afk: false }
  await bots.updatePresence(BOT_ID, idle)
  // As a bot host from before marks stores it: the same token, and no mark.
  const { sealedToken } = (await storage.loadBot(BOT_ID)) ?? { sealedToken: '' }
  const storeUnmarked = storage.storeSealedToken as (id: string, sealed: string) => Promise<void>
  await storeUnmarked(BOT_ID, sealedToken)
  await storage.setBotOnline(BOT_ID, sealedToken, {
    shardCount: 1,
    gatewayUrl: gateway.url,
    until: IDLE_TIMEOUT_MS,
  })
  await storage.setBotPresence(BOT_ID, JSON.stringify(idle))
  expect(await storage.loadBot(BOT_ID)).toMatchObject({ tokenMark: null })

  await bots.use(BOT_ID, 'private-token-a')
  expect(await storage.loadBot(BOT_ID)).toMatchObject({
    tokenMark: tokenMark('private-token-a'),
    presence: JSON.stringify(idle),
    online: { shardCount: 1 },
  })

  await bots.close()
  await gateway.close()
  await storage.close()
})

it('hears from storage that a workflow was enabled or disabled elsewhere, and of no other change', async () => {
  const storage = await inMemoryStorage()
  const heard: Array<string | undefined> = []
  const bots = startHost(storage, manualClock(), async () => new Response(null, { status: 503 }), {
    onWorkflowsChanged: (botId) => heard.push(botId),
  })
  await storage.publishWorkflow({
    botId: BOT_ID,
    name: 'greeter',
    source: '',
    grants: { operations: [], families: [], hosts: [] },
    events: [],
    intents: 1,
    actorId: ACTOR_ID,
  })
  // Toggled until this host's push is live, since a change before that isn't heard.
  let enabled = false
  await vi.waitFor(async () => {
    enabled = !enabled
    await storage.setEnabledRevision(BOT_ID, 'greeter', enabled ? 1 : null, ACTOR_ID, new Date())
    expect(heard).toContain(BOT_ID)
  })
  const before = heard.length
  await storage.useBot(OTHER_BOT_ID, 'mark', 'handoff', 1_000)
  await storage.setEnabledRevision(BOT_ID, 'greeter', enabled ? null : 1, ACTOR_ID, new Date())
  await vi.waitFor(() => expect(heard.length).toBe(before + 1))
  expect(heard.slice(before)).toEqual([BOT_ID])

  await bots.close()
  await storage.close()
})
