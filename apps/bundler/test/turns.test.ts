import { createServer, type IncomingMessage } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { bundlerServer } from '../src/testing.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

it('builds the next workflow after a publish whose caller hung up never finishes', async () => {
  // A registry that never answers, so the first build stalls on its install.
  const stalled: IncomingMessage[] = []
  const registry = createServer((request) => stalled.push(request))
  await new Promise<void>((listening) => registry.listen(0, '127.0.0.1', listening))
  cleanup.push(() => {
    registry.closeAllConnections()
    registry.close()
  })
  const { port } = registry.address() as { port: number }
  const worker = await bundlerServer(`http://127.0.0.1:${port}/`, { turnMs: 1_000 })
  cleanup.push(worker.close)

  const hangUp = new AbortController()
  const first = fetch(worker.connection.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${worker.connection.secret}` },
    body: JSON.stringify({ source: 'export {}', dependencies: { stall: '1.0.0' } }),
    signal: hangUp.signal,
  }).catch(() => undefined)
  await vi.waitFor(() => expect(stalled).toHaveLength(1))
  hangUp.abort()
  await first

  const next = await worker.bundler({
    source: "import { Client } from 'discord.js'\nnew Client({ intents: [] })",
    dependencies: {},
  })

  expect(next.bundle).toContain('require("discord.js")')
}, 30_000)
