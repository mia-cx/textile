import { storageServer } from '@textile/storage/testing'
import { expect, it } from 'vitest'

const BOT_ID = '345678901234567890'
const OFFLINE_BOT_ID = '456789012345678901'
const online = { shardCount: 1, gatewayUrl: 'wss://gateway.test', until: 1e15 }

const setup = async () => {
  const server = await storageServer()
  const storage = await server.connect()
  const close = async () => {
    await storage.close()
    await server.close()
  }
  return { server, storage, close }
}

it('extends leases and reads live ones, the online bots, and waiting requests, taking none', async () => {
  const { storage, close } = await setup()
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  await storage.setBotOnline(BOT_ID, 'sealed-a', online)
  await storage.storeSealedToken(OFFLINE_BOT_ID, 'sealed-b', 'mark-b')
  const { hold } = await storage.claimLease('host:a', 'host-a', 0, 1_000)
  await storage.claimLease('pin:b', 'host-b', 0, 1_000)
  await storage.claimLease('shard:c', 'host-b', 0, 1_000)
  const fences = [
    { lease: 'host:a', hold },
    { lease: 'pin:b', hold: 'not-ours' },
  ]

  expect(await storage.checkIn(fences, 500, 1_000, ['host:', 'pin:'])).toEqual({
    renewed: ['host:a'],
    live: ['host:a', 'pin:b'],
    bots: {
      online: [
        {
          botId: BOT_ID,
          sealedToken: 'sealed-a',
          intents: 0,
          held: false,
          presence: null,
          ...online,
        },
      ],
      requested: false,
    },
  })

  // A request waits until a host takes it, however many check in.
  await storage.useBot(OFFLINE_BOT_ID, 'mark-b', 'handoff', 1_000)
  for (let host = 0; host < 2; host += 1)
    expect(await storage.checkIn([], 500, 1_000, [])).toMatchObject({ bots: { requested: true } })
  expect(await storage.takeBotRequests()).toHaveLength(1)
  // Extended at 500, only the first lease outlives 1,000.
  expect((await storage.checkIn([], 1_200, 1_000, ['host:', 'pin:'])).live).toEqual(['host:a'])
  await close()
})

it('extends leases even when it cannot read the bots', async () => {
  const { server, storage, close } = await setup()
  const { hold } = await storage.claimLease('host:a', 'host-a', 0, 1_000)
  await server.sql('DROP TABLE bot_requests')

  expect(await storage.checkIn([{ lease: 'host:a', hold }], 500, 1_000, [])).toEqual({
    renewed: ['host:a'],
    live: [],
    bots: { failed: expect.stringContaining('bot_requests') },
  })
  await close()
})
