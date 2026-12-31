import { inMemoryStorage } from '@textile/storage/testing'
import { afterEach, expect, it } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const BOT_ID = '345678901234567890'
const MIA = '111111111111111111'
const SOMEONE = '222222222222222222'
const stopped = {
  botId: BOT_ID,
  running: false,
  shards: [],
  kept: false,
  rejectedCode: null,
  role: 'manage',
}

it("lists a bot for whoever called with the token it has stored, until that token's replaced", async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)

  // A call before the token is stored links nothing yet; storing it makes the link count.
  await storage.linkBot(MIA, BOT_ID, 'mark-a')
  expect(await storage.linkedBots(MIA, 0)).toEqual([])
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  expect(await storage.linkedBots(MIA, 0)).toEqual([stopped])

  // Someone calling with a token that isn't the stored one gets nothing.
  await storage.linkBot(SOMEONE, BOT_ID, 'mark-forged')
  expect(await storage.linkedBots(SOMEONE, 0)).toEqual([])

  // Textile running its shards shows.
  await storage.setBotOnline(BOT_ID, 'sealed-a', {
    shardCount: 1,
    gatewayUrl: 'wss://gateway.test',
    until: Date.now() + 60_000,
  })
  expect(await storage.linkedBots(MIA, 0)).toEqual([{ ...stopped, running: true, shards: [null] }])

  // A new token lapses the old link, until its person calls with the new token.
  await storage.storeSealedToken(BOT_ID, 'sealed-b', 'mark-b')
  expect(await storage.linkedBots(MIA, 0)).toEqual([])
  await storage.linkBot(MIA, BOT_ID, 'mark-b')
  expect(await storage.linkedBots(MIA, 0)).toEqual([stopped])

  // One of their agents still calling with the old token, or a bad one, leaves the link standing.
  await storage.linkBot(MIA, BOT_ID, 'mark-a')
  await storage.linkBot(MIA, BOT_ID, 'mark-forged')
  expect(await storage.linkedBots(MIA, 0)).toEqual([stopped])

  // A replacement a bot host is still checking keeps its link through another agent's bad token,
  // so the bot lists as soon as the host stores it.
  await storage.linkBot(MIA, BOT_ID, 'mark-c')
  await storage.linkBot(MIA, BOT_ID, 'mark-also-forged')
  await storage.storeSealedToken(BOT_ID, 'sealed-c', 'mark-c')
  expect(await storage.linkedBots(MIA, 0)).toEqual([stopped])
})

it('lists a bot for whoever Discord names on its team, with the strongest of their roles', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  expect(await storage.botTeamCheckedAt(BOT_ID)).toBeUndefined()

  await storage.setBotTeam(
    BOT_ID,
    [
      { userId: MIA, role: 'view' },
      { userId: SOMEONE, role: 'view' },
    ],
    1_000,
  )
  expect(await storage.botTeamCheckedAt(BOT_ID)).toBe(1_000)
  expect(await storage.linkedBots(SOMEONE, 0)).toEqual([{ ...stopped, role: 'view' }])
  // A token link manages, whatever the team says.
  await storage.linkBot(MIA, BOT_ID, 'mark-a')
  expect(await storage.linkedBots(MIA, 0)).toEqual([stopped])

  // A team read again replaces the last: whoever left it loses the bot.
  await storage.setBotTeam(BOT_ID, [{ userId: MIA, role: 'manage' }], 2_000)
  expect(await storage.linkedBots(SOMEONE, 0)).toEqual([])
  expect(await storage.botTeamCheckedAt(BOT_ID)).toBe(2_000)

  // A team not read since `teamSince`, as when Discord stops answering its token, grants nothing.
  await storage.setBotTeam(BOT_ID, [{ userId: SOMEONE, role: 'manage' }], 3_000)
  expect(await storage.linkedBots(SOMEONE, 3_000)).toEqual([stopped])
  expect(await storage.linkedBots(SOMEONE, 3_001)).toEqual([])
  // A central from before teams calls with no cutoff and knows no roles, so it gets token links
  // alone, never a team grant it would take for managing.
  expect(await storage.linkedBots(SOMEONE)).toEqual([])
  expect(await storage.linkedBots(MIA)).toEqual([stopped])
})

it('names the teams to read again: the person’s stale ones, then hosted bots never read', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const OTHER_BOT = '345678901234567891'
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  await storage.storeSealedToken(OTHER_BOT, 'sealed-b', 'mark-b')
  expect(await storage.teamsToCheck(MIA, 5_000, 10)).toEqual([BOT_ID, OTHER_BOT])

  await storage.setBotTeam(BOT_ID, [{ userId: MIA, role: 'view' }], 1_000)
  await storage.setBotTeam(OTHER_BOT, [], 9_000)
  // Mia's team on the first bot is stale; the other was read lately and names nobody.
  expect(await storage.teamsToCheck(MIA, 5_000, 10)).toEqual([BOT_ID])
  // Someone it doesn't name yet still has it read again, as it may name them now.
  expect(await storage.teamsToCheck(SOMEONE, 5_000, 10)).toEqual([BOT_ID])
  expect(await storage.teamsToCheck(SOMEONE, 10_000, 10)).toEqual([BOT_ID, OTHER_BOT])
  expect(await storage.teamsToCheck(MIA, 500, 10)).toEqual([])
})

it('puts a team whose read keeps failing behind the others', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const NEVER_READ = '345678901234567891'
  const READ_ONCE = '345678901234567892'
  for (const botId of [BOT_ID, NEVER_READ, READ_ONCE])
    await storage.storeSealedToken(botId, 'sealed', 'mark')
  await storage.setBotTeam(BOT_ID, [], 1_000)
  await storage.setBotTeam(READ_ONCE, [], 2_000)
  expect(await storage.teamsToCheck(MIA, 5_000, 1)).toEqual([NEVER_READ])

  // Neither read worked, so both are still to be read, after the one that wasn't tried.
  await storage.tryBotTeam(NEVER_READ, 3_000)
  await storage.tryBotTeam(BOT_ID, 4_000)
  expect(await storage.teamsToCheck(MIA, 5_000, 10)).toEqual([READ_ONCE, NEVER_READ, BOT_ID])
  expect(await storage.botTeamCheckedAt(BOT_ID)).toBe(1_000)
})

it('never lists a made-up bot to read, but does one just added whose token isn’t stored yet', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const JUST_ADDED = '345678901234567891'
  await storage.storeSealedToken(BOT_ID, 'sealed', 'mark')
  await storage.setBotTeam(JUST_ADDED, [{ userId: MIA, role: 'manage' }], 1_000)

  await storage.tryBotTeam('999999999999999999', 2_000)
  await storage.tryBotTeam(JUST_ADDED, 3_000)
  await storage.tryBotTeam(BOT_ID, 4_000)
  expect(await storage.teamsToCheck(SOMEONE, 5_000, 10)).toEqual([JUST_ADDED, BOT_ID])
})
