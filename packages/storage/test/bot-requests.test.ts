import { inMemoryStorage } from '@textile/storage/testing'
import { afterEach, expect, it, vi } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const BOT_ID = '345678901234567890'

it('asks a bot host for a bot only while it is not online with the token an agent called with', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const changed: string[] = []
  let live = false
  cleanup.push(
    await storage.watch({
      optOutChanged: () => {},
      botChanged: ({ bot }) => changed.push(bot),
      live: () => {
        live = true
      },
      lost: () => {},
    }),
  )
  await vi.waitFor(() => expect(live).toBe(true))

  // An unknown bot needs a host, and every host hears so. A later call's request replaces it.
  expect(await storage.useBot(BOT_ID, 'mark-a', 'handoff-1', 1_000)).toBe(true)
  await vi.waitFor(() => expect(changed).toEqual([BOT_ID]))
  expect(await storage.useBot(BOT_ID, 'mark-a', 'handoff-2', 1_000)).toBe(true)
  // One host takes the requests; another finds none left.
  expect(await storage.takeBotRequests()).toEqual([{ botId: BOT_ID, handoff: 'handoff-2' }])
  expect(await storage.takeBotRequests()).toEqual([])

  // Online with that token, a call only keeps it online.
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  const online = { shardCount: 1, gatewayUrl: 'wss://gateway.test', until: 1_000 }
  await storage.setBotOnline(BOT_ID, 'sealed-a', online)
  expect(await storage.useBot(BOT_ID, 'mark-a', 'handoff-3', 5_000)).toBe(false)
  expect((await storage.loadBot(BOT_ID))?.online?.until).toBe(5_000)
  expect(await storage.takeBotRequests()).toEqual([])

  // A new token needs a host again.
  expect(await storage.useBot(BOT_ID, 'mark-b', 'handoff-4', 5_000)).toBe(true)
  expect(await storage.takeBotRequests()).toEqual([{ botId: BOT_ID, handoff: 'handoff-4' }])

  // A token Discord refused stays refused, whoever calls with it.
  await storage.setBotOffline(BOT_ID, { rejectedCode: 4004 })
  expect(await storage.useBot(BOT_ID, 'mark-a', 'handoff-5', 5_000)).toBe(false)
  expect(await storage.takeBotRequests()).toEqual([])
})
