import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it } from 'vitest'

const BOT_ID = '345678901234567890'
const LEASE = `shard:${BOT_ID}:0`
const TOKEN = 'v1.sealed-token'

const setup = async () => {
  const storage = await inMemoryStorage()
  await storage.storeSealedToken(BOT_ID, TOKEN)
  await storage.setBotOnline(BOT_ID, TOKEN, { shardCount: 1, gatewayUrl: 'wss://g', until: 1e15 })
  const session = async () =>
    (await storage.loadOnlineBots())[0]?.sessions.find(({ shardId }) => shardId === 0)
  return { storage, session }
}

it('keeps a hold while its holder extends it, and makes a new one each time the lease is taken', async () => {
  const { storage } = await setup()
  const first = await storage.claimLease(LEASE, 'host-a', 0, 1_000)
  expect((await storage.claimLease(LEASE, 'host-a', 500, 1_000, first.hold)).hold).toBe(first.hold)
  expect(await storage.renewLeases([{ lease: LEASE, hold: first.hold }], 600, 1_000)).toEqual([
    LEASE,
  ])

  // The same holder takes the lease again after it expired, or without naming its hold.
  const again = await storage.claimLease(LEASE, 'host-a', 5_000, 1_000, first.hold)
  expect(again.hold).not.toBe(first.hold)
  expect((await storage.claimLease(LEASE, 'host-a', 5_100, 1_000)).hold).not.toBe(again.hold)
  expect(await storage.renewLeases([{ lease: LEASE, hold: first.hold }], 5_200, 1_000)).toEqual([])
  await storage.close()
})

it("drops an earlier hold's writes once the lease is taken again, even by the same holder", async () => {
  const { storage, session } = await setup()
  const earlier = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1)).hold }
  const later = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 10, 1e15)).hold }
  await storage.storeSealedSession(BOT_ID, 0, 'newer', later)

  // The earlier hold's writes, delayed until now.
  await storage.storeSealedSession(BOT_ID, 0, 'older', earlier)
  expect((await session())?.sealedSession).toBe('newer')
  await storage.deleteSession(BOT_ID, 0, earlier)
  expect((await session())?.sealedSession).toBe('newer')
  await storage.releaseLease(earlier)
  expect(await storage.liveLeases('shard:', 20)).toEqual([LEASE])

  await storage.deleteSession(BOT_ID, 0, later)
  expect(await session()).toBeUndefined()
  await storage.close()
})

it('ends a session made under an earlier hold only if nobody saved one since', async () => {
  const { storage, session } = await setup()
  const first = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1)).hold }
  await storage.storeSealedSession(BOT_ID, 0, 'a', first)
  const other = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-b', 10, 1)).hold }
  await storage.storeSealedSession(BOT_ID, 0, 'b', other)
  const again = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 20, 1)).hold }

  // host-a's end of the session it made under its first hold, delayed until it took the lease back.
  await storage.storeSealedSession(BOT_ID, 0, 'a-ended', { ...again, madeUnder: first.hold })
  await storage.deleteSession(BOT_ID, 0, { ...again, madeUnder: first.hold })
  expect((await session())?.sealedSession).toBe('b')

  // With nobody in between, the end lands.
  await storage.storeSealedSession(BOT_ID, 0, 'a-again', again)
  const last = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 30, 1e15)).hold }
  await storage.storeSealedSession(BOT_ID, 0, 'a-ended', { ...last, madeUnder: again.hold })
  expect((await session())?.sealedSession).toBe('a-ended')
  await storage.deleteSession(BOT_ID, 0, { ...last, madeUnder: last.hold })
  expect(await session()).toBeUndefined()
  await storage.close()
})

it("ends a bot's sessions as it comes online, but those its running shards saved", async () => {
  const storage = await inMemoryStorage()
  await storage.storeSealedToken(BOT_ID, TOKEN)
  const taken = `shard:${BOT_ID}:1`
  const before = { lease: taken, hold: (await storage.claimLease(taken, 'host-a', 0, 1)).hold }
  await storage.storeSealedSession(BOT_ID, 1, 'taken', before)
  await storage.claimLease(taken, 'host-b', 10, 1e15)
  // Saved by a host that crashed: its hold is the lease's still, but expired.
  const expired = `shard:${BOT_ID}:2`
  const crashed = { lease: expired, hold: (await storage.claimLease(expired, 'host-c', 0, 1)).hold }
  await storage.storeSealedSession(BOT_ID, 2, 'crashed', crashed)
  // A shard another call to bring the bot online already started.
  const running = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1e15)).hold }
  await storage.storeSealedSession(BOT_ID, 0, 'running', running)

  await storage.setBotOnline(BOT_ID, TOKEN, { shardCount: 3, gatewayUrl: 'wss://g', until: 1e15 })
  const sessions = (await storage.loadOnlineBots())[0]?.sessions
  expect(sessions?.map(({ shardId, sealedSession }) => [shardId, sealedSession])).toEqual([
    [0, 'running'],
  ])
  await storage.close()
})

it("refuses a late save from a shard on a bot's replaced token, until its lease is taken afresh", async () => {
  const { storage, session } = await setup()
  const old = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1e15)).hold }
  await storage.storeSealedSession(BOT_ID, 0, 'old', old)

  await storage.storeSealedToken(BOT_ID, 'v1.replacement')
  // The old shard's save, delayed until after the token changed.
  await storage.storeSealedSession(BOT_ID, 0, 'old-late', old)
  await storage.setBotOnline(BOT_ID, 'v1.replacement', {
    shardCount: 1,
    gatewayUrl: 'wss://g',
    until: 1e15,
  })
  expect(await session()).toBeUndefined()
  // The old shard keeps its lease until its host stops it.
  expect(await storage.renewLeases([old], 10, 1e15)).toEqual([LEASE])
  expect((await storage.claimLease(LEASE, 'host-a', 20, 1e15, old.hold)).hold).toBe(old.hold)

  await storage.releaseLease(old)
  const fresh = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 30, 1e15)).hold }
  await storage.storeSealedSession(BOT_ID, 0, 'new', fresh)
  expect((await session())?.sealedSession).toBe('new')
  await storage.close()
})
