import { shardLease } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { afterEach, expect, it } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const BOT_ID = '345678901234567890'
const MANAGER = '111111111111111111'
const BY = { actorId: MANAGER, via: 'dashboard' } as const
const MINUTE = 60_000

/** Storage with one stored bot, linked to `MANAGER`, and `bring`, which brings it online. */
const setup = async (shardCount = 1) => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  await storage.linkBot(MANAGER, BOT_ID, 'mark-a')
  return {
    storage,
    bring: () =>
      storage.setBotOnline(BOT_ID, 'sealed-a', {
        shardCount,
        gatewayUrl: 'wss://gateway.test',
        until: Date.now() + MINUTE,
      }),
    listed: async () => (await storage.linkedBots(MANAGER, 0))[0],
  }
}

it("tells each shard's state while its host holds its lease, and none after", async () => {
  const { storage, bring, listed } = await setup(2)
  expect((await listed())?.shards).toEqual([])
  await bring()
  expect((await listed())?.shards).toEqual([null, null])

  const now = Date.now()
  const lease = shardLease(BOT_ID, 1)
  const { hold } = await storage.claimLease(lease, 'host-a', now, MINUTE)
  const say = (state: 'ready' | 'resuming') =>
    storage.checkIn([{ lease, hold, state }], now, MINUTE, [])
  await say('ready')
  expect((await listed())?.shards).toEqual([null, 'ready'])
  // Extending the lease by a claim says nothing new.
  await storage.claimLease(lease, 'host-a', now, MINUTE, hold)
  expect((await listed())?.shards).toEqual([null, 'ready'])
  await say('resuming')
  expect((await listed())?.shards).toEqual([null, 'resuming'])

  // The next host has seen nothing yet, and the last one's late word changes nothing.
  await storage.releaseLease({ lease, hold })
  expect((await listed())?.shards).toEqual([null, null])
  const next = await storage.claimLease(lease, 'host-b', now, MINUTE)
  await say('ready')
  expect((await listed())?.shards).toEqual([null, null])

  // A host that died stops counting once its lease runs out.
  await storage.releaseLease({ lease, hold: next.hold })
  const past = now - 2 * MINUTE
  const dead = await storage.claimLease(lease, 'host-c', past, MINUTE)
  await storage.checkIn([{ lease, hold: dead.hold, state: 'ready' }], past, MINUTE, [])
  expect((await listed())?.shards).toEqual([null, null])
})

it('keeps a bot online for as long as someone asks, past its idle time and a new token', async () => {
  const { storage, bring, listed } = await setup()

  // Offline, a host is asked to bring it online on its stored token.
  await storage.holdBot(BOT_ID, BY)
  expect(await storage.takeBotRequests()).toEqual([{ botId: BOT_ID, handoff: null }])
  await bring()
  const later = Date.now() + 2 * MINUTE
  expect(await storage.setBotOffline(BOT_ID, { idleAt: later })).toBe(false)
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  expect(await listed()).toMatchObject({ running: false, kept: true })
  await bring()

  expect(await storage.releaseBot(BOT_ID, BY)).toBe(true)
  expect(await listed()).toMatchObject({ running: true, kept: false })
  expect(await storage.setBotOffline(BOT_ID, { idleAt: later })).toBe(true)
  // Asking again changes nothing, so it isn't logged.
  expect(await storage.releaseBot(BOT_ID, BY)).toBe(false)
  expect((await storage.changeLog(BOT_ID, 10)).map(({ action }) => action)).toEqual([
    'go-offline',
    'keep-online',
  ])
})
