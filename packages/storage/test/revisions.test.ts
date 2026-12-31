import { createServer } from 'node:http'
import { connectStorage, REVISIONS_KEPT } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { afterEach, expect, it } from 'vitest'
import { PRUNE } from '../src/worker/methods.ts'

const BOT_ID = '345678901234567890'
const HUMAN = '234567890123456789'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

it('reads revisions from a storage Worker older than secrets and databases as declaring neither', async () => {
  // A revision as the Worker answered before revisions declared secrets.
  const revision = {
    workflowId: 'workflow-1',
    botId: '345678901234567890',
    name: 'greeter',
    revision: 1,
    source: 'export default {}',
    bundle: null,
    packages: [],
    grants: { operations: [], families: [], hosts: [] },
    events: [],
    intents: 0,
    route: false,
    schedules: [],
    publishedBy: '234567890123456789',
    publishedAt: { $date: 0 },
  }
  const server = createServer(async (request, response) => {
    if (request.url === '/') return response.writeHead(204).end()
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const { method } = JSON.parse(Buffer.concat(chunks).toString())
    const result = method === 'enabledRevisions' ? [revision] : revision
    response.writeHead(200).end(JSON.stringify({ result }))
  })
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  cleanup.push(() => new Promise((closed) => server.close(closed)))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server has no port')
  const storage = await connectStorage({ url: `http://127.0.0.1:${address.port}`, secret: 's' })

  expect(await storage.loadWorkflowRevision(revision.botId, revision.name)).toMatchObject({
    secrets: [],
    database: false,
  })
  expect(
    (await storage.enabledRevisions()).map(({ secrets, database }) => ({ secrets, database })),
  ).toEqual([{ secrets: [], database: false }])
  const published = await storage.publishWorkflow({
    ...revision,
    bundle: revision.source,
    actorId: revision.publishedBy,
  })
  expect(published).toMatchObject({ secrets: [], database: false })
})

/**
 * Workflow `greeter` published two past `REVISIONS_KEPT` with revision 1 enabled throughout, and
 * which of its revisions a table holds.
 */
const pastTheLimit = async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const storage = await server.connect()
  cleanup.push(storage.close)
  const publish = (revision: number) =>
    storage.publishWorkflow({
      botId: BOT_ID,
      name: 'greeter',
      source: `// ${revision}`,
      bundle: `bundled ${revision}`,
      activity: [{ path: '/index.html', contentType: 'text/html', base64: btoa(`${revision}`) }],
      packages: [],
      grants: { operations: [], families: [], hosts: [] },
      events: [],
      intents: 0,
      route: false,
      schedules: [],
      actorId: HUMAN,
    })
  const { workflowId } = await publish(1)
  await storage.setEnabledRevision(BOT_ID, 'greeter', 1, HUMAN, new Date())
  for (let revision = 2; revision <= REVISIONS_KEPT + 2; revision += 1) await publish(revision)
  const stored = async (table: string) =>
    (
      await server.sql(
        `SELECT DISTINCT revision FROM ${table} WHERE workflow_id = ? ORDER BY revision`,
        workflowId,
      )
    ).map(({ revision }) => revision)
  return { storage, stored }
}

/** The newest `REVISIONS_KEPT` of the revisions `pastTheLimit` publishes. */
const NEWEST = Array.from({ length: REVISIONS_KEPT }, (_, index) => index + 3)
/** Where a revision and its files are stored. */
const TABLES = ['workflow_revisions', 'workflow_bundle_parts', 'workflow_activity_parts']

it(`keeps a workflow's ${REVISIONS_KEPT} newest revisions and its enabled one, deleting the rest with their bundles`, async () => {
  const { storage, stored } = await pastTheLimit()

  for (const table of TABLES) expect(await stored(table)).toEqual([1, ...NEWEST])
  expect(await storage.loadWorkflowRevision(BOT_ID, 'greeter', 2)).toBeUndefined()
  expect((await storage.enabledRevisions(BOT_ID)).map(({ revision }) => revision)).toEqual([1])
})

it.each([
  ['enabling the newest', REVISIONS_KEPT + 2],
  ['disabling the workflow', null],
])(
  `deletes an enabled revision older than the newest ${REVISIONS_KEPT} once %s replaces it`,
  async (_, enabled) => {
    const { storage, stored } = await pastTheLimit()

    await storage.setEnabledRevision(BOT_ID, 'greeter', enabled, HUMAN, new Date())

    for (const table of TABLES) expect(await stored(table)).toEqual(NEWEST)
  },
)

it('refuses to enable a revision that was deleted, and keeps the one that runs', async () => {
  const { storage } = await pastTheLimit()

  expect(await storage.setEnabledRevision(BOT_ID, 'greeter', 2, HUMAN, new Date())).toBe(false)

  expect((await storage.enabledRevisions(BOT_ID)).map(({ revision }) => revision)).toEqual([1])
})

it("prunes by reading only the workflow's own revisions, through their primary key's index", async () => {
  const server = await storageServer()
  cleanup.push(server.close)

  const plan = await server.sql(`EXPLAIN QUERY PLAN ${PRUNE}`, BOT_ID, 'greeter', REVISIONS_KEPT)

  // The primary key of a table with a rowid is its first automatic index.
  const details = plan.map(({ detail }) => String(detail))
  expect(details).toContain(
    'SEARCH workflow_revisions USING COVERING INDEX sqlite_autoindex_workflow_revisions_1 (workflow_id=? AND revision<?)',
  )
  expect(details.filter((detail) => detail.startsWith('SCAN'))).toEqual([])
})
