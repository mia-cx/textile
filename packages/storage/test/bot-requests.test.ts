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

it('keeps a request until the host that took it is done, or gives it to another once its time is up', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const first = { botId: BOT_ID, handoff: 'handoff-a' }
  await storage.useBot(BOT_ID, 'mark-a', 'handoff-a', 1_000, true)
  expect(await storage.takeBotRequests({ now: 0, until: 60_000 })).toEqual([first])
  expect(await storage.takeBotRequests({ now: 59_999, until: 119_999 })).toEqual([])
  expect(await storage.takeBotRequests({ now: 60_000, until: 120_000 })).toEqual([first])
  // The first host finishes late: the second has it now.
  await storage.finishBotRequest(first, 60_000)

  // A newer token is a request of its own, which finishing the old one leaves, even once another
  // host has taken it at the same moment.
  const newer = { botId: BOT_ID, handoff: 'handoff-b' }
  await storage.useBot(BOT_ID, 'mark-b', 'handoff-b', 1_000, true)
  expect(await storage.takeBotRequests({ now: 60_000, until: 120_000 })).toEqual([newer])
  await storage.finishBotRequest(first, 120_000)
  expect(await storage.takeBotRequests({ now: 120_000, until: 180_000 })).toEqual([newer])
  await storage.finishBotRequest(newer, 180_000)
  expect(await storage.takeBotRequests({ now: 500_000, until: 560_000 })).toEqual([])
})

it('keeps a token checked with Discord queued until a host takes it, whatever unchecked calls follow', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  // The old token is stored, the bot offline, and Discord has not refused it yet.
  await storage.storeSealedToken(BOT_ID, 'sealed-old', 'mark-old')

  // The new token, checked with Discord, waits for a host; an agent still on the old token calls.
  expect(await storage.useBot(BOT_ID, 'mark-new', 'handoff-new', 1_000, true)).toBe(true)
  // The unchecked call asks no host with its handoff, and says so.
  expect(await storage.useBot(BOT_ID, 'mark-old', 'handoff-old', 1_000)).toBe(false)
  expect(await storage.takeBotRequests()).toEqual([{ botId: BOT_ID, handoff: 'handoff-new' }])

  // Without a checked one waiting, the newest call's request stands, as before.
  await storage.useBot(BOT_ID, 'mark-a', 'handoff-a', 1_000)
  await storage.useBot(BOT_ID, 'mark-b', 'handoff-b', 1_000)
  expect(await storage.takeBotRequests()).toEqual([{ botId: BOT_ID, handoff: 'handoff-b' }])
  // A checked one replaces a checked one.
  await storage.useBot(BOT_ID, 'mark-c', 'handoff-c', 1_000, true)
  await storage.useBot(BOT_ID, 'mark-d', 'handoff-d', 1_000, true)
  expect(await storage.takeBotRequests()).toEqual([{ botId: BOT_ID, handoff: 'handoff-d' }])
})
