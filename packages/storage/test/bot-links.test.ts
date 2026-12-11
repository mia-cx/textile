import { inMemoryStorage } from '@textile/storage/testing'
import { afterEach, expect, it } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const BOT_ID = '345678901234567890'
const MIA = '111111111111111111'
const SOMEONE = '222222222222222222'
const stopped = { botId: BOT_ID, running: false, rejectedCode: null }

it("lists a bot for whoever called with the token it has stored, until that token's replaced", async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)

  // A call before the token is stored links nothing yet; storing it makes the link count.
  await storage.linkBot(MIA, BOT_ID, 'mark-a')
  expect(await storage.linkedBots(MIA)).toEqual([])
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  expect(await storage.linkedBots(MIA)).toEqual([stopped])

  // Someone calling with a token that isn't the stored one gets nothing.
  await storage.linkBot(SOMEONE, BOT_ID, 'mark-forged')
  expect(await storage.linkedBots(SOMEONE)).toEqual([])

  // Textile running its shards shows.
  await storage.setBotOnline(BOT_ID, 'sealed-a', {
    shardCount: 1,
    gatewayUrl: 'wss://gateway.test',
    until: Date.now() + 60_000,
  })
  expect(await storage.linkedBots(MIA)).toEqual([{ ...stopped, running: true }])

  // A new token lapses the old link, until its person calls with the new token.
  await storage.storeSealedToken(BOT_ID, 'sealed-b', 'mark-b')
  expect(await storage.linkedBots(MIA)).toEqual([])
  await storage.linkBot(MIA, BOT_ID, 'mark-b')
  expect(await storage.linkedBots(MIA)).toEqual([stopped])

  // One of their agents still calling with the old token, or a bad one, leaves the link standing.
  await storage.linkBot(MIA, BOT_ID, 'mark-a')
  await storage.linkBot(MIA, BOT_ID, 'mark-forged')
  expect(await storage.linkedBots(MIA)).toEqual([stopped])

  // A replacement a bot host is still checking keeps its link through another agent's bad token,
  // so the bot lists as soon as the host stores it.
  await storage.linkBot(MIA, BOT_ID, 'mark-c')
  await storage.linkBot(MIA, BOT_ID, 'mark-also-forged')
  await storage.storeSealedToken(BOT_ID, 'sealed-c', 'mark-c')
  expect(await storage.linkedBots(MIA)).toEqual([stopped])
})
