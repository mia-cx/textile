import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { expect, it } from 'vitest'
import { createRelay } from '../src/relay.ts'
import { config, discordOAuth, executor } from './login-fixture.ts'

it('requires an operator-supplied relay URL before starting login', async () => {
  const child = await promisify(execFile)(process.execPath, [
    'scripts/login.mjs',
    '--no-open',
  ]).then(
    () => ({ code: 0, stdout: '', stderr: '' }),
    (failure: { code: number; stdout: string; stderr: string }) => failure,
  )
  expect(child.code).toBe(1)
  expect(child.stdout).toBe('')
  expect(child.stderr).toContain('Ask your relay operator for its MCP URL.')
  expect(child.stderr).toContain('Usage: node scripts/login.mjs https://HOST/mcp')
})

it('logs in through the CLI loopback callback and writes an owner-only credential file without bot secrets', async () => {
  const oauth = discordOAuth()
  let handle: ReturnType<typeof toNodeHandler>
  /** The Cloudflare Access service token on each request, by path, as `id:secret`. */
  const access = new Map<string, string>()
  const server = createServer((request, response) => {
    access.set(
      new URL(request.url ?? '/', 'http://localhost').pathname,
      `${request.headers['cf-access-client-id']}:${request.headers['cf-access-client-secret']}`,
    )
    void handle(
      {
        method: request.method ?? 'GET',
        url: request.url ?? '/',
        headers: request.headers,
        [Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
      },
      response,
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing test port')
  const issuer = `http://127.0.0.1:${address.port}`
  const relay = createRelay(
    { ...config, allowedHosts: ['127.0.0.1'], login: { ...config.login, publicBaseUrl: issuer } },
    executor(),
    oauth.fetch,
  )
  handle = toNodeHandler(relay)
  const directory = await mkdtemp(join(tmpdir(), 'textile-login-'))
  const output = join(directory, 'login.json')
  const child = spawn(
    process.execPath,
    ['scripts/login.mjs', `${issuer}/mcp`, '--no-open', '--output', output],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      // As for a relay behind Cloudflare Access.
      env: {
        ...process.env,
        TEXTILE_ACCESS_CLIENT_ID: 'access-id',
        TEXTILE_ACCESS_CLIENT_SECRET: 'access-secret',
      },
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
  try {
    const authorization = await new Promise<string>((resolve) => {
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
        const url = /http:\/\/127\.0\.0\.1:\d+\/authorize\?[^\s]+/.exec(stderr)?.[0]
        if (url !== undefined) resolve(url)
      })
    })
    const started = await fetch(authorization, { redirect: 'manual' })
    const cookie = started.headers.get('set-cookie')?.split(';')[0] ?? ''
    const discord = new URL(started.headers.get('location') ?? '')
    const callback = new URL(`${issuer}/auth/discord/callback`)
    callback.search = new URLSearchParams({
      state: discord.searchParams.get('state') ?? '',
      code: 'discord-code',
      iss: 'https://discord.com',
    }).toString()
    const consent = await fetch(callback, { headers: { cookie }, redirect: 'manual' })
    const grant = /name="grant" value="([^"]+)"/.exec(await consent.text())?.[1] ?? ''
    const connected = await fetch(`${issuer}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, origin: issuer },
      body: new URLSearchParams({ grant, decision: 'allow' }),
    })
    const received = await fetch(connected.headers.get('location') ?? '')
    expect(received.status).toBe(200)
    expect(await exited).toBe(0)
    expect(stdout).toBe('')
    const credentials = JSON.parse(await readFile(output, 'utf8'))
    expect(credentials.resource).toBe(`${issuer}/mcp`)
    expect(credentials.access_token).toEqual(expect.any(String))
    expect(credentials.refresh_token).toEqual(expect.any(String))
    expect(JSON.stringify(credentials)).not.toContain('private-')
    expect((await stat(output)).mode & 0o777).toBe(0o600)
    // Every request the helper makes carries the Access service token.
    expect(access.get('/register')).toBe('access-id:access-secret')
    expect(access.get('/token')).toBe('access-id:access-secret')
  } finally {
    child.kill()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})
