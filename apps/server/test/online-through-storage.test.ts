import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createTokenVault } from '@textile/bot-host'
import { type FakeConnection, fakeGateway } from '@textile/bot-host/testing'
import { storageServer } from '@textile/storage/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { createRelay } from '../src/relay.ts'
import { forwardToBotHosts, recordAgentCalls } from '../src/tiers.ts'
import { BOT_ID, botToken, config, discordOAuth, login } from './login-fixture.ts'
import { reservedPort } from './support/ports.ts'

/** The built binary: `pnpm check` builds before testing. */
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const NETWORK = fileURLToPath(new URL('./support/discord-network.ts', import.meta.url))
const SECRET = 'test-bot-host-secret-0123456789abcdef'
const KEY = Buffer.alloc(32, 1)
const TOKEN = botToken()

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/** An HTTP server on 127.0.0.1 answering with `handle` until the test ends. Resolves its URL. */
const listen = async (handle: Parameters<typeof createServer>[1]) => {
  const server = createServer(handle)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise((closed) => server.close(closed)))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Discord's REST API, for checking the bot's token and saying how to shard it. */
const fakeRest = (gatewayUrl: string) =>
  listen((request, response) => {
    if (request.headers.authorization !== `Bot ${TOKEN}`) return response.writeHead(401).end()
    const path = new URL(request.url ?? '/', 'http://discord.test').pathname
    response.writeHead(200, { 'content-type': 'application/json' })
    if (path === '/api/v10/users/@me') {
      return response.end(JSON.stringify({ id: BOT_ID, bot: true, username: 'bot' }))
    }
    const limit = { total: 1000, remaining: 1000, reset_after: 86_400_000, max_concurrency: 1 }
    response.end(JSON.stringify({ url: gatewayUrl, shards: 1, session_start_limit: limit }))
  })

/** Start the real binary as a bot host and resolve once it listens; `stop` resolves once it exits. */
const startHost = (env: Record<string, string>) =>
  new Promise<{ readonly stop: () => Promise<void> }>((resolve, reject) => {
    const { DISCORD_OAUTH_ALLOWED_USER_IDS: _, STORAGE_URL: __, ...inherited } = process.env
    const child = spawn(process.execPath, ['--import', NETWORK, BIN], {
      env: {
        ...inherited,
        MCP_TRANSPORT: 'http',
        DISCORD_MCP_TIER: 'bot-host',
        BOT_HOST_SECRET: SECRET,
        TOKEN_VAULT_KEY: KEY.toString('base64'),
        DISCORD_OAUTH_ALLOWED_USER_IDS: '234567890123456789',
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const exited = once(child, 'close')
    const stop = async () => {
      child.kill('SIGTERM')
      await exited
    }
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.includes('listening on')) resolve({ stop })
    })
    void exited.then(() => reject(new Error(`The bot host exited: ${stderr}`)))
  })

const listTools = (accessToken: string) =>
  new Request('https://relay.test/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/list',
      'mcp-protocol-version': '2026-07-28',
      authorization: `Bearer ${accessToken}`,
      'x-discord-bot-token': TOKEN,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })

const first = (connection: FakeConnection | undefined) => connection?.received[0]?.op

it('brings a bot online on a bot host after an agent call central sends no host, and again after the host restarts', async () => {
  const storage = await storageServer()
  cleanup.push(storage.close)
  const gateway = await fakeGateway()
  cleanup.push(gateway.close)
  const rest = await fakeRest(gateway.url)
  const port = await reservedPort()
  const host = `http://127.0.0.1:${port}`
  const hostEnv = {
    BOT_HOSTS: host,
    BOT_HOST_URL: host,
    MCP_HTTP_PORT: String(port),
    STORAGE_URL: storage.connection.url,
    STORAGE_SECRET: storage.connection.secret,
    FAKE_DISCORD_URL: rest,
    TEST_CALLER: host,
  }
  let bot = await startHost(hostEnv)
  cleanup.push(() => bot.stop())

  // Central's host list names only a stand-in, so nothing central forwards reaches the bot host.
  let forwarded = 0
  const standIn = await listen((_, response) => {
    forwarded += 1
    response.writeHead(503).end()
  })
  const central = await storage.connect()
  cleanup.push(central.close)
  const members = { hosts: [standIn], secret: SECRET }
  const relay = createRelay(
    config,
    forwardToBotHosts(
      members,
      recordAgentCalls(central, members, () => {}),
    ),
    discordOAuth().fetch,
  )
  const { tokens } = await login(relay)

  expect((await relay.fetch(listTools(tokens.access_token))).status).toBe(503)
  expect(forwarded).toBe(1)
  await vi.waitFor(() => expect(first(gateway.connections[0])).toBe(2), { timeout: 15_000 })

  // Its session is stored, so the restarted host resumes it.
  gateway.connections[0]?.send({ op: 0, t: 'MESSAGE_CREATE', s: 7, d: {} })
  const vault = createTokenVault(KEY, central)
  await vi.waitFor(
    async () => expect((await vault.loadOnline())[0]?.sessions.get(0)?.sequence).toBe(7),
    { timeout: 10_000 },
  )
  await bot.stop()
  bot = await startHost(hostEnv)
  await vi.waitFor(() => expect(first(gateway.connections[1])).toBe(6), { timeout: 15_000 })
  expect(forwarded).toBe(1)
}, 60_000)
