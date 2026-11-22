import { inMemoryStorage } from '@discord-mcp/storage/testing'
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
