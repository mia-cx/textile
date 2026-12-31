import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { signIn } from '../src/login.ts'
import { mcpRequest } from '../src/relay.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

it('keeps a login that replaces one whose refresh is under way', async () => {
  const refreshing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const signedIn = Promise.withResolvers<void>()
  const tokens = (name: string) => ({
    access_token: `${name}-access`,
    refresh_token: `${name}-refresh`,
    expires_in: 7 * 24 * 3600,
  })
  /** The relay, which answers the refresh only once the new sign-in has its tokens. */
  const answer = async (path: string, body: string) => {
    if (path === '/register') return { client_id: 'new-client' }
    if (path === '/mcp') return { jsonrpc: '2.0', id: 1, result: {} }
    if (new URLSearchParams(body).get('grant_type') === 'authorization_code') {
      signedIn.resolve()
      return tokens('new')
    }
    refreshing.resolve()
    await release.promise
    return tokens('old-rotated')
  }
  const server = createServer(async (request, response) => {
    const answered = await answer(request.url ?? '', await text(request))
    response.setHeader('content-type', 'application/json').end(JSON.stringify(answered))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const directory = await mkdtemp(join(tmpdir(), 'textile-login-'))
  vi.stubEnv('DISCORD_MCP_CONFIG_DIR', directory)
  const printed = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  cleanup.push(
    () => rm(directory, { recursive: true, force: true }),
    () => server.close(),
    () => server.closeAllConnections(),
    () => vi.unstubAllEnvs(),
    () => printed.mockRestore(),
  )
  const output = join(directory, 'login.json')
  // Expiring within a day, so the next request refreshes it first.
  await writeFile(
    output,
    JSON.stringify({
      resource: `${issuer}/mcp`,
      client_id: 'old-client',
      access_token: 'old-access',
      refresh_token: 'old-refresh',
      expires_at: Math.floor(Date.now() / 1000) + 60,
    }),
  )

  const request = mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, '2025-06-18')
  await refreshing.promise
  const replacing = signIn({
    endpoint: `${issuer}/mcp`,
    output,
    replace: true,
    open: false,
    clientName: 'test',
  })
  const authorization = await vi.waitFor(() => {
    const url = /http\S+\/authorize\S+/.exec(printed.mock.calls.join('\n'))?.[0]
    if (url === undefined) throw new Error('No sign-in URL yet.')
    return new URL(url)
  })
  const callback = new URL(authorization.searchParams.get('redirect_uri') ?? '')
  callback.search = new URLSearchParams({
    state: authorization.searchParams.get('state') ?? '',
    iss: issuer,
    code: 'code',
  }).toString()
  await fetch(callback)
  await signedIn.promise
  // Long enough for a sign-in that doesn't wait for the refresh to save its login first.
  await delay(300)
  release.resolve()
  await Promise.all([request, replacing])

  expect(JSON.parse(await readFile(output, 'utf8'))).toMatchObject({
    client_id: 'new-client',
    access_token: 'new-access',
    refresh_token: 'new-refresh',
  })
})
