import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createSecretVault, createTokenVault } from '@textile/bot-host'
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

/**
 * Start the real binary as a bot host and resolve once it listens; `stop` resolves once it exits, and
 * `log` is what it said so far.
 */
const startHost = (env: Record<string, string>) =>
  new Promise<{ readonly stop: () => Promise<void>; readonly log: () => string }>(
    (resolve, reject) => {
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
        if (stderr.includes('listening on')) resolve({ stop, log: () => stderr })
      })
      void exited.then(() => reject(new Error(`The bot host exited: ${stderr}`)))
    },
  )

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

it('keeps a bot online while two bot hosts restart in turn through a change of the vault key', async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const gateway = await fakeGateway()
  cleanup.push(gateway.close)
  const storage = await server.connect()
  cleanup.push(storage.close)
  const rest = await fakeRest(gateway.url)
  const ports = [await reservedPort(), await reservedPort()]
  const urls = ports.map((port) => `http://127.0.0.1:${port}`)
  const OLD = KEY.toString('base64')
  const NEW_KEY = Buffer.alloc(32, 2)
  const NEW = NEW_KEY.toString('base64')
  const start = (index: number, vaultKeys: string) =>
    startHost({
      BOT_HOSTS: urls.join(),
      BOT_HOST_URL: urls[index] ?? '',
      MCP_HTTP_PORT: String(ports[index]),
      STORAGE_URL: server.connection.url,
      STORAGE_SECRET: server.connection.secret,
      FAKE_DISCORD_URL: rest,
      TEST_CALLER: urls[index] ?? '',
      TOKEN_VAULT_DERIVED_KEYS: 'true',
      TOKEN_VAULT_KEY: vaultKeys,
    })
  /** Resolves once the bot has one open connection, with its session started or resumed. */
  const greeted = new Set<FakeConnection>()
  const online = () =>
    vi.waitFor(() => {
      const open = gateway.connections.filter(({ closeCode }) => closeCode === undefined)
      expect(open).toHaveLength(1)
      const [connection] = open
      expect(first(connection)).toBeDefined()
      if (connection === undefined || greeted.has(connection)) return
      greeted.add(connection)
      if (first(connection) === 6) connection.send({ op: 0, t: 'RESUMED', s: 2, d: {} })
    }, 20_000)

  await createTokenVault(KEY, storage, { derivedKeys: true }).store(BOT_ID, TOKEN)
  await createSecretVault(KEY, storage, { derivedKeys: true }).set(BOT_ID, 'API_KEY', 'private')
  const hosts = [await start(0, OLD), await start(1, OLD)]
  cleanup.push(() => Promise.all(hosts.map((host) => host.stop())))
  await storage.holdBot(BOT_ID, { actorId: '234567890123456789', via: 'dashboard' })
  await online()

  for (const vaultKeys of [`${OLD},${NEW}`, `${NEW},${OLD}`, NEW]) {
    for (const index of [1, 0]) {
      await hosts[index]?.stop()
      hosts[index] = await start(index, vaultKeys)
      await online()
    }
    if (vaultKeys !== `${NEW},${OLD}`) continue
    // The last host to restart says nothing is left under the old key, by what envelopes end with.
    const { tokens, secrets } = await vi.waitFor(async () => {
      expect(hosts[0]?.log()).toContain('Every token is under key')
      return storage.envelopesSealedAs('')
    })
    const [tokenKey, secretKey] = [tokens[0]?.sealedToken, secrets[0]?.sealedValue].map((sealed) =>
      sealed?.split('.').at(-1),
    )
    expect(hosts[0]?.log()).toContain(
      `Every token is under key ${tokenKey}, and every secret under key ${secretKey}.`,
    )
    // A host with only the old key now stops as it starts, leaving the bot to the other.
    await hosts[1]?.stop()
    await expect(start(1, OLD)).rejects.toThrow('No key here opens the vault envelope')
    hosts[1] = await start(1, vaultKeys)
    await online()
  }

  // One session throughout, resumed by whichever host took it, and everything opens on the new key.
  expect(gateway.connections.filter((connection) => first(connection) === 2)).toHaveLength(1)
  expect(gateway.connections.length).toBeGreaterThan(1)
  expect((await createTokenVault(NEW_KEY, storage).load(BOT_ID))?.token).toBe(TOKEN)
  expect(await createSecretVault(NEW_KEY, storage).load(BOT_ID, ['API_KEY'])).toEqual(
    new Map([['API_KEY', 'private']]),
  )
}, 120_000)

it('gives up its bots within its grace period, while storage doesn’t answer its schedules', async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const storage = await server.connect()
  cleanup.push(storage.close)
  const gateway = await fakeGateway()
  cleanup.push(gateway.close)
  await createTokenVault(KEY, storage).store(BOT_ID, TOKEN)
  await createTokenVault(KEY, storage).setOnline(BOT_ID, TOKEN, {
    shardCount: 1,
    gatewayUrl: gateway.url,
    until: Date.now() + 86_400_000,
  })
  /** Reads of the schedules, which this storage leaves waiting. */
  const waiting: Array<() => void> = []
  const slow = await listen(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    if (body.includes('scheduledWorkflows')) {
      waiting.push(() => response.destroy())
      return
    }
    // The host asks for `/` as it connects, and does without the feed of changes.
    if (request.url !== '/rpc') return response.writeHead(request.url === '/' ? 200 : 404).end()
    const answer = await fetch(new URL('/rpc', server.connection.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${server.connection.secret}` },
      body,
    })
    response.writeHead(answer.status).end(await answer.text())
  })
  cleanup.push(() => {
    for (const drop of waiting) drop()
  })
  const port = await reservedPort()
  const host = await startHost({
    BOT_HOSTS: `http://127.0.0.1:${port}`,
    BOT_HOST_URL: `http://127.0.0.1:${port}`,
    MCP_HTTP_PORT: String(port),
    STORAGE_URL: slow,
    STORAGE_SECRET: server.connection.secret,
    FAKE_DISCORD_URL: await fakeRest(gateway.url),
    TEST_CALLER: 'host',
  })
  cleanup.push(() => host.stop())
  await vi.waitFor(() => expect(first(gateway.connections[0])).toBe(2), 15_000)
  await vi.waitFor(() => expect(waiting).toHaveLength(1), 5_000)
  const shards = () => storage.liveLeases('shard:', Date.now())
  expect(await shards()).toHaveLength(1)

  const stopping = Date.now()
  void host.stop()
  await vi.waitFor(() => expect(host.log()).toContain('Stopping with events still running'), 10_000)
  await vi.waitFor(async () => expect(await shards()).toEqual([]), 2_000)

  // Docker kills a container 10 seconds after it is told to stop.
  expect(Date.now() - stopping).toBeLessThan(10_000)
}, 60_000)

it('runs every event it accepted before it stops, since the next host resumes past them', async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const storage = await server.connect()
  cleanup.push(storage.close)
  const gateway = await fakeGateway()
  cleanup.push(gateway.close)
  await createTokenVault(KEY, storage).store(BOT_ID, TOKEN)
  await storage.publishWorkflow({
    botId: BOT_ID,
    name: 'listener',
    source: '',
    bundle: '',
    grants: { operations: [], families: [], hosts: [] },
    events: ['messageCreate'],
    intents: 1 << 9,
    actorId: '234567890123456789',
  })
  await storage.setEnabledRevision(BOT_ID, 'listener', 1, '234567890123456789', new Date())
  /** The dispatch Worker: it notes each message posted, and answers when the test says so. */
  const posted: string[] = []
  const answers: Array<() => void> = []
  const dispatch = await listen(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    posted.push(JSON.parse(body).input.event.d.id)
    answers.push(() => response.writeHead(200).end('{}'))
  })
  const port = await reservedPort()
  const host = await startHost({
    BOT_HOSTS: `http://127.0.0.1:${port}`,
    BOT_HOST_URL: `http://127.0.0.1:${port}`,
    MCP_HTTP_PORT: String(port),
    STORAGE_URL: server.connection.url,
    STORAGE_SECRET: server.connection.secret,
    FAKE_DISCORD_URL: await fakeRest(gateway.url),
    TEST_CALLER: 'host',
    WORKFLOW_DISPATCH_URL: dispatch,
    DISPATCH_SECRET: 'dispatch-secret',
  })
  await vi.waitFor(() => expect(first(gateway.connections[0])).toBe(2), 15_000)
  const say = (id: string, sequence: number) =>
    gateway.connections[0]?.send({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: sequence,
      d: { id, guild_id: '1', channel_id: '2', author: { id: '3' }, content: '', mentions: [] },
    })
  say('first', 2)
  say('second', 3)
  await vi.waitFor(() => expect(posted).toEqual(['first']), 5_000)

  // The second waits for the first when the host is told to stop.
  const stopped = host.stop()
  await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBeDefined(), 5_000)
  answers[0]?.()
  await vi.waitFor(() => expect(posted).toEqual(['first', 'second']), 5_000)
  answers[1]?.()
  await stopped

  // Another host may take the bot at once.
  expect(await storage.liveLeases('shard:', Date.now())).toEqual([])
}, 60_000)
