import { storageServer } from '@textile/storage/testing'
import { afterEach, expect, it } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const BOT_ID = '345678901234567890'
const MIA = '111111111111111111'
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

const setUp = async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const storage = await server.connect()
  /** Connect an agent of Mia's named `id`, last used `ago` milliseconds ago. */
  const connect = async (id: string, ago: number) => {
    await storage.createClientGrant({ id, userId: MIA, clientId: 'client', clientName: id })
    const at = Date.now() - ago
    await server.sql(
      'UPDATE client_grants SET created_at = ?, last_used_at = ? WHERE id = ?',
      at,
      at,
      id,
    )
    return at
  }
  const listed = async () =>
    (await storage.clientGrants(MIA)).map(({ id, lastUsedAt }) => [id, lastUsedAt?.getTime()])
  return { ...server, storage, connect, listed }
}

it("writes an agent's last use at most once a minute", async () => {
  const { storage, connect, listed } = await setUp()
  const recent = await connect('recent', MINUTE_MS / 2)
  const older = await connect('older', 2 * MINUTE_MS)
  expect(await storage.useClientGrant('recent', MIA)).toBe(true)
  expect(await storage.useClientGrant('older', MIA)).toBe(true)
  expect(new Map((await listed()) as Array<[string, number]>)).toEqual(
    new Map([
      ['recent', recent],
      ['older', expect.toSatisfy((at: number) => at >= older + MINUTE_MS)],
    ]),
  )
})

it('keeps the bots a person first let an agent act as, for them alone, until they revoke it', async () => {
  const { storage } = await setUp()
  const grant = { id: 'agent', userId: MIA, clientId: 'client', clientName: 'agent' }
  await storage.createClientGrant({ ...grant, bots: [BOT_ID] })
  // The same consent answered again, with more bots.
  await storage.createClientGrant({ ...grant, bots: [BOT_ID, '345678901234567891'] })
  expect(await storage.grantedBots('agent', MIA)).toEqual([BOT_ID])
  expect(await storage.grantedBots('agent', '222222222222222222')).toEqual([])
  await storage.revokeClientGrant(MIA, 'agent')
  expect(await storage.grantedBots('agent', MIA)).toEqual([])
})

it('keeps a bot online for an agent on its stored token, or asks a host unless Discord refused it', async () => {
  const { storage } = await setUp()
  const use = (until: number) => storage.useGrantedBot('agent', MIA, BOT_ID, until)
  // Nothing is stored for the bot, so no host could bring it online.
  await use(1_000)
  expect(await storage.takeBotRequests()).toEqual([])

  await storage.storeSealedToken(BOT_ID, 'sealed', 'mark')
  // Added to the request of a person who kept the bot online, which lapses if they let it go.
  await storage.holdBot(BOT_ID, { actorId: MIA, via: 'dashboard' })
  await use(1_000)
  expect(await storage.takeBotRequests()).toEqual([{ botId: BOT_ID, handoff: null, byAgent: true }])
  await storage.setBotOnline(BOT_ID, 'sealed', { shardCount: 1, gatewayUrl: 'wss://g', until: 1 })
  await use(5_000)
  expect((await storage.loadBot(BOT_ID))?.online?.until).toBe(5_000)

  await storage.setBotOffline(BOT_ID, { rejectedCode: 4004 })
  await use(9_000)
  expect(await storage.takeBotRequests()).toEqual([])
})

it('forgets an agent whose sign-in lapsed unused, but still names it on a revision it published', async () => {
  const { storage, connect, listed, sql } = await setUp()
  await connect('current', 29 * DAY_MS)
  await connect('lapsed', 32 * DAY_MS)
  await connect('publisher', 32 * DAY_MS)
  await storage.publishWorkflow({
    botId: BOT_ID,
    name: 'greeter',
    source: '',
    bundle: '',
    packages: [],
    grants: { operations: [], families: [], hosts: [] },
    events: [],
    intents: 0,
    route: false,
    schedules: [],
    actorId: MIA,
    via: 'agent',
    grantId: 'publisher',
  })
  await storage.pruneClientGrants()

  expect((await listed()).map(([id]) => id)).toEqual(['current'])
  expect(await sql('SELECT id FROM client_grants ORDER BY id')).toEqual([
    { id: 'current' },
    { id: 'publisher' },
  ])
  expect(await storage.listWorkflowRevisions(BOT_ID, 'greeter')).toMatchObject([
    { revision: 1, client: 'publisher' },
  ])
})
