import { createServer } from 'node:http'
import { connectStorage } from '@textile/storage'
import { afterEach, expect, it } from 'vitest'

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
