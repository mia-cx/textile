import type { BotChange } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { afterEach, expect, it, vi } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const BOT_ID = '345678901234567890'
const HUMAN = '234567890123456789'
const NO_GRANTS = { operations: [], families: [], hosts: [] }

/**
 * Bot hosts cache which revisions of a bot's workflows run. Central changes them on Cloudflare,
 * so every bot host hears each change as storage commits it, marked apart from the bot's other
 * changes, which don't touch that cache.
 */
it('tells every bot host when which revisions of a bot’s workflows run changes, and only then', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const heard: BotChange[] = []
  let live = false
  cleanup.push(
    await storage.watch({
      optOutChanged: () => {},
      botChanged: (change) => heard.push(change),
      live: () => {
        live = true
      },
      lost: () => {},
    }),
  )
  await vi.waitFor(() => expect(live).toBe(true))

  const published = await storage.publishWorkflow({
    botId: BOT_ID,
    name: 'greeter',
    source: '',
    grants: NO_GRANTS,
    events: ['messageCreate'],
    intents: 1 << 9,
    actorId: HUMAN,
  })
  await storage.setEnabledRevision(BOT_ID, 'greeter', published.revision, HUMAN, new Date())
  await vi.waitFor(() => expect(heard).toContainEqual({ bot: BOT_ID, workflows: true }))

  heard.length = 0
  await storage.useBot(BOT_ID, 'mark', 'handoff', 1_000)
  await vi.waitFor(() => expect(heard).toContainEqual({ bot: BOT_ID }))
  expect(heard).not.toContainEqual({ bot: BOT_ID, workflows: true })

  heard.length = 0
  await storage.deleteWorkflow(BOT_ID, 'greeter', HUMAN)
  await vi.waitFor(() => expect(heard).toContainEqual({ bot: BOT_ID, workflows: true }))
})

it('logs a bot’s changes newest first, its own only, a change to the whole bot without a workflow', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const published = await storage.publishWorkflow({
    botId: BOT_ID,
    name: 'greeter',
    source: '',
    grants: NO_GRANTS,
    events: ['messageCreate'],
    intents: 1 << 9,
    actorId: HUMAN,
    via: 'agent',
  })
  const secret = { action: 'set-secret', subject: 'KEY', actorId: HUMAN, via: 'dashboard' } as const
  await storage.recordChange(BOT_ID, { workflowName: null, ...secret })
  await storage.recordChange('456789012345678901', { workflowName: null, ...secret })
  // A change whose source went unrecorded, as every change before sources were.
  await storage.deleteWorkflow(BOT_ID, 'greeter', HUMAN)

  const at = expect.any(Date)
  expect(await storage.changeLog(BOT_ID, 10)).toEqual([
    {
      workflowName: 'greeter',
      action: 'delete',
      revision: null,
      subject: null,
      actorId: HUMAN,
      via: null,
      commit: null,
      at,
    },
    { workflowName: null, revision: null, ...secret, commit: null, at },
    {
      workflowName: 'greeter',
      action: 'publish',
      revision: published.revision,
      subject: null,
      actorId: HUMAN,
      via: 'agent',
      commit: null,
      at,
    },
  ])
})

it('logs a token change once a bot host stores it, as whoever brought it first, however their call reached the host', async () => {
  const storage = await inMemoryStorage()
  cleanup.push(storage.close)
  const OTHER = '123456789012345678'
  await storage.storeSealedToken(BOT_ID, 'sealed-a', 'mark-a')
  // Two new tokens on their way at once: one in an unchecked call, as one forwarded to a bot host
  // is, the other checked with Discord already.
  await storage.useBot(BOT_ID, 'mark-b', 'handoff-b', 1_000, false, {
    actorId: HUMAN,
    via: 'agent',
  })
  await storage.useBot(BOT_ID, 'mark-c', 'handoff-c', 1_000, true, {
    actorId: OTHER,
    via: 'dashboard',
  })
  // The stored token, brought again, is no change, and neither is storing one again.
  await storage.useBot(BOT_ID, 'mark-a', 'handoff-a', 1_000, true, { actorId: OTHER, via: 'agent' })
  await storage.storeSealedToken(BOT_ID, 'sealed-b', 'mark-b')
  await storage.storeSealedToken(BOT_ID, 'sealed-b', 'mark-b')
  await storage.storeSealedToken(BOT_ID, 'sealed-c', 'mark-c')

  const tokenChanges = (await storage.changeLog(BOT_ID, 10)).map(({ action, actorId, via }) => ({
    action,
    actorId,
    via,
  }))
  expect(tokenChanges).toEqual([
    { action: 'set-token', actorId: OTHER, via: 'dashboard' },
    { action: 'set-token', actorId: HUMAN, via: 'agent' },
  ])
})
