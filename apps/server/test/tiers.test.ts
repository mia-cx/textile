import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createBotRuntimes, createTokenVault } from '@textile/bot-host'
import { manualClock } from '@textile/bot-host/testing'
import type { Storage } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createRelay } from '../src/relay.ts'
import { ownerOf } from '../src/router.ts'
import type { ServeRoute } from '../src/routes.ts'
import {
  createBotHost,
  forwardRoutesToBotHosts,
  forwardToBotHosts,
  routeDispatches,
} from '../src/tiers.ts'
import { botToken, config, discordOAuth, executor, login } from './login-fixture.ts'
import { reservedPort } from './support/ports.ts'

/** The built binary: `pnpm check` builds before testing, and transpiling at startup is slow under load. */
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const NETWORK = fileURLToPath(new URL('./support/discord-network.ts', import.meta.url))
const SECRET = 'test-bot-host-secret-0123456789abcdef'
const GUILD_ID = '123456789012345678'
/** Requests Discord allows per bot on the guild route before it answers 429. */
const GUILD_LIMIT = 2

interface DiscordCall {
  readonly caller: string
  readonly path: string
  readonly bot: string | undefined
}

/**
 * Discord's REST and OAuth endpoints over HTTP. The guild route enforces a per-bot limit and
 * advertises it the way Discord does, so a client that shares rate-limit state never sees a 429.
 */
const fakeDiscord = async (tokens: ReadonlyMap<string, string>) => {
  const oauth = discordOAuth()
  const calls: DiscordCall[] = []
  const guildCalls = new Map<string, number>()
  let tooManyRequests = 0
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://discord.test').pathname
    const caller = String(request.headers['x-test-caller'])
    let body = ''
    for await (const chunk of request) body += String(chunk)
    if (path.includes('/oauth2/')) {
      calls.push({ caller, path, bot: undefined })
      const answer = await oauth.fetch(`https://discord.com${path}`, {
        method: request.method ?? 'GET',
        headers: { authorization: request.headers.authorization ?? '' },
        ...(body === '' ? {} : { body }),
      })
      response.writeHead(answer.status, { 'content-type': 'application/json' })
      return response.end(await answer.text())
    }
    const bot = tokens.get(request.headers.authorization?.replace(/^Bot /, '') ?? '')
    calls.push({ caller, path, bot })
    if (bot === undefined) return response.writeHead(401).end('{"message":"401: Unauthorized"}')
    if (path === '/api/v10/users/@me') {
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ id: bot, bot: true, username: 'bot' }))
    }
    const used = (guildCalls.get(bot) ?? 0) + 1
    guildCalls.set(bot, used)
    const limit = {
      'x-ratelimit-limit': String(GUILD_LIMIT),
      'x-ratelimit-remaining': String(Math.max(0, GUILD_LIMIT - used)),
      'x-ratelimit-reset-after': '60',
      'x-ratelimit-bucket': 'guild',
      'content-type': 'application/json',
    }
    if (used > GUILD_LIMIT) {
      tooManyRequests += 1
      response.writeHead(429, { ...limit, 'retry-after': '60', 'x-ratelimit-scope': 'user' })
      return response.end(
        JSON.stringify({ message: 'You are being rate limited.', retry_after: 60, global: false }),
      )
    }
    response.writeHead(200, limit)
    response.end(JSON.stringify({ id: GUILD_ID, name: `guild of ${bot}` }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    oauth,
    calls,
    tooManyRequests: () => tooManyRequests,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** Start the real server binary as `name` and resolve with its port once it listens. */
/**
 * Start a tier's process, adding its stop to `stops` at once, so a sibling that fails to start
 * still lets teardown stop this one.
 */
const startTier = (
  name: string,
  discordUrl: string,
  env: Record<string, string>,
  stops: Array<() => void>,
) =>
  new Promise<{ readonly url: string }>((resolve, reject) => {
    const { DISCORD_OAUTH_ALLOWED_USER_IDS: _, STORAGE_URL: __, ...inherited } = process.env
    const child = spawn(process.execPath, ['--import', NETWORK, BIN], {
      env: {
        ...inherited,
        MCP_TRANSPORT: 'http',
        MCP_HTTP_PORT: '0',
        FAKE_DISCORD_URL: discordUrl,
        TEST_CALLER: name,
        BOT_HOST_SECRET: SECRET,
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    stops.push(() => child.kill('SIGTERM'))
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      const port = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stderr)?.[1]
      if (port !== undefined) {
        resolve({ url: `http://127.0.0.1:${port}` })
      }
    })
    child.on('close', () => reject(new Error(`${name} exited: ${stderr}`)))
  })

/** A bot ID that `owner` owns among `hosts`. */
const botOwnedBy = (hosts: string[], owner: string) => {
  for (let id = 345678901234567890n; ; id += 1n) {
    if (ownerOf(hosts, String(id)) === owner) return String(id)
  }
}

const getGuild = (central: string, accessToken: string, token: string) =>
  fetch(`${central}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': 'discord_api_read',
      'mcp-protocol-version': '2026-07-28',
      authorization: `Bearer ${accessToken}`,
      'x-discord-bot-token': token,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
        name: 'discord_api_read',
        arguments: { operationId: 'get_guild', path: { guild_id: GUILD_ID } },
      },
    }),
  })

describe('central and bot-host tiers', () => {
  const stops: Array<() => void> = []
  let discord: Awaited<ReturnType<typeof fakeDiscord>>
  let hosts: string[]
  let centrals: string[]
  let accessToken: string
  const bots: Array<{ id: string; token: string; host: string }> = []

  beforeAll(async () => {
    const ports = [await reservedPort(), await reservedPort()]
    hosts = ports.map((port) => `http://127.0.0.1:${port}`)
    for (const [index, host] of hosts.entries()) {
      const id = botOwnedBy(hosts, host)
      bots.push({ id, token: botToken(id, `private-secret-${index}`), host })
    }
    discord = await fakeDiscord(new Map(bots.map((bot) => [bot.token, bot.id])))
    const membership = { BOT_HOSTS: hosts.join(','), DISCORD_MCP_TIER: 'bot-host' }
    const started = await Promise.all([
      ...hosts.map((host, index) =>
        startTier(
          host,
          discord.url,
          { ...membership, BOT_HOST_URL: host, MCP_HTTP_PORT: String(ports[index]) },
          stops,
        ),
      ),
      ...['central-a', 'central-b'].map((name) =>
        startTier(
          name,
          discord.url,
          {
            BOT_HOSTS: hosts.join(','),
            DISCORD_MCP_TIER: 'central',
            PUBLIC_BASE_URL: config.login.publicBaseUrl,
            DISCORD_OAUTH_CLIENT_ID: config.login.clientId,
            DISCORD_OAUTH_CLIENT_SECRET: 'test-client-secret',
            OAUTH_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
          },
          stops,
        ),
      ),
    ])
    centrals = started.slice(2).map((tier) => tier.url)
    // Relay logins are stateless, so one minted here with the centrals' key works on both.
    const issuer = createRelay(config, executor(), discord.oauth.fetch)
    accessToken = (await login(issuer)).tokens.access_token
  }, 60_000)

  afterAll(async () => {
    for (const stop of stops) stop()
    await discord?.close()
  })

  it("runs each bot's requests on its owning host, through one rate limiter, from any central", async () => {
    // Discord's first answer teaches the limiter the guild route's bucket.
    for (const bot of bots)
      expect((await getGuild(centrals[0] ?? '', accessToken, bot.token)).status).toBe(200)

    const parallel = bots.flatMap((bot) =>
      [0, 1, 2, 3].map((n) => getGuild(centrals[n % 2] ?? '', accessToken, bot.token)),
    )
    const results = await Promise.all(
      (await Promise.all(parallel)).map(async (response) => ({
        status: response.status,
        body: await response.json(),
      })),
    )
    expect(results.every((result) => result.status === 200)).toBe(true)
    const succeeded = results.filter((result) => result.body.result?.isError !== true)
    expect(succeeded).toHaveLength(bots.length)

    expect(discord.tooManyRequests()).toBe(0)
    for (const bot of bots) {
      const restCalls = discord.calls.filter((call) => call.bot === bot.id)
      expect(new Set(restCalls.map((call) => call.caller))).toEqual(new Set([bot.host]))
      expect(restCalls.filter((call) => call.path.includes('/guilds/'))).toHaveLength(GUILD_LIMIT)
    }
    // Central checks logins with Discord but never acts as a bot.
    const centralCalls = discord.calls.filter((call) => call.caller.startsWith('central'))
    expect(centralCalls.length).toBeGreaterThan(0)
    expect(centralCalls.every((call) => call.path.includes('/oauth2/'))).toBe(true)
  }, 30_000)

  it('forwards a request whose body arrives in chunks', async () => {
    const [bot] = bots
    const listed = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest(`${centrals[0]}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-method': 'tools/list',
          'mcp-protocol-version': '2026-07-28',
          authorization: `Bearer ${accessToken}`,
          'x-discord-bot-token': bot?.token ?? '',
        },
      })
      request.on('response', (response) => {
        let body = ''
        response.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
      })
      request.on('error', reject)
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      })
      // Two writes without a Content-Length make Node send Transfer-Encoding: chunked.
      request.write(body.slice(0, 10))
      request.end(body.slice(10))
    })
    // The whole request arrived: the server read the method and answered with the tools.
    const { status, body } = await listed
    expect(status).toBe(200)
    const answer = JSON.parse(body) as { result?: { tools?: Array<{ name: string }> } }
    expect(answer.result?.tools?.map((tool) => tool.name)).toContain('discord_api_read')
  })

  it('refuses requests that skip central or reach a host that does not own the bot', async () => {
    const [owned, other] = bots
    const direct = (host: string, authorization: string) =>
      fetch(`${host}/mcp`, {
        method: 'POST',
        headers: { authorization, 'x-discord-bot-token': owned?.token ?? '' },
      })
    expect((await direct(owned?.host ?? '', `Bearer ${accessToken}`)).status).toBe(401)
    const misrouted = await direct(other?.host ?? '', `Bearer ${SECRET}`)
    expect(misrouted.status).toBe(503)
    expect(misrouted.headers.get('retry-after')).toBe('1')
  })
})

describe('forwarding to a bot host', () => {
  it('reports a host that refuses central as a server fault, not a failed login', async () => {
    const host = createServer((_request, response) => response.writeHead(401).end()).listen(
      0,
      '127.0.0.1',
    )
    await once(host, 'listening')
    const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`
    const forward = forwardToBotHosts({ hosts: [url], secret: SECRET })
    const response = await forward(
      new Request('https://relay.test/mcp', { method: 'POST', body: '{}' }),
      '',
      '345678901234567890',
      undefined,
    )
    host.close()
    expect(response.status).toBe(502)
  })

  it('names the human central authenticated to the bot host, never one the client names', async () => {
    const botId = '345678901234567890'
    const human = '234567890123456789'
    const named: unknown[] = []
    const host = createServer((request, response) => {
      named.push(request.headers['x-discord-mcp-actor'])
      response.writeHead(200).end('{}')
    }).listen(0, '127.0.0.1')
    await once(host, 'listening')
    const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`

    await forwardToBotHosts({ hosts: [url], secret: SECRET })(
      new Request('https://relay.test/mcp', {
        method: 'POST',
        headers: { 'x-discord-mcp-actor': '999999999999999999' },
        body: '{}',
      }),
      '',
      botId,
      human,
    )
    host.close()
    expect(named).toEqual([human])

    const execute = vi.fn(async () => new Response(null))
    await createBotHost({ hosts: [url], secret: SECRET, self: url }, execute).fetch(
      new Request(`${url}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${SECRET}`,
          'x-discord-bot-token': botToken(botId),
          'x-discord-mcp-actor': human,
        },
      }),
    )
    expect(execute).toHaveBeenCalledWith(expect.any(Request), botToken(botId), botId, human)
  })

  it("runs a workflow route on the bot's owner with the caller's own headers, never the secret", async () => {
    const botId = '345678901234567890'
    const serve = vi.fn<ServeRoute>(
      async () =>
        new Response('accepted', {
          status: 202,
          headers: { 'content-type': 'text/plain', 'set-cookie': 'relay-session=forged' },
        }),
    )
    let botHost: ReturnType<typeof createBotHost> | undefined
    const host = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += String(chunk)
      const answer = await botHost?.fetch(
        new Request(`http://127.0.0.1${request.url}`, {
          method: request.method ?? 'GET',
          headers: request.headers as Record<string, string>,
          ...(body === '' ? {} : { body }),
        }),
      )
      response.writeHead(answer?.status ?? 500, Object.fromEntries(answer?.headers ?? []))
      response.end(await answer?.text())
    }).listen(0, '127.0.0.1')
    await once(host, 'listening')
    const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`
    botHost = createBotHost({ hosts: [url], secret: SECRET, self: url }, executor(), {
      route: serve,
    })
    const relay = createRelay(config, forwardToBotHosts({ hosts: [url], secret: SECRET }), fetch, {
      route: forwardRoutesToBotHosts({ hosts: [url], secret: SECRET }),
    })

    const response = await relay.fetch(
      new Request(`https://relay.test/workflows/${botId}/deploys/github?delivery=1`, {
        method: 'POST',
        headers: { authorization: 'Bearer webhook-secret', cookie: 'relay-session=private' },
        body: 'payload',
      }),
    )
    const skipped = await fetch(`${url}/workflows/${botId}/deploys`, {
      method: 'POST',
      body: '{}',
    })
    // A redirect status reaches the caller as it would locally, not as the host being down.
    serve.mockResolvedValueOnce(
      new Response(null, { status: 303, headers: { location: 'https://elsewhere.test/' } }),
    )
    const redirected = await relay.fetch(
      new Request(`https://relay.test/workflows/${botId}/deploys`, { method: 'POST' }),
    )
    host.close()

    expect(response.status).toBe(202)
    expect(await response.text()).toBe('accepted')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(redirected.status).toBe(303)
    expect(redirected.headers.get('location')).toBeNull()
    expect(serve).toHaveBeenCalledTimes(2)
    const [servedBot, name, request] = serve.mock.calls[0] ?? []
    expect([servedBot, name]).toEqual([botId, 'deploys'])
    expect(request).toMatchObject({
      method: 'POST',
      url: `https://relay.test/workflows/${botId}/deploys/github?delivery=1`,
      body: Buffer.from('payload').toString('base64'),
    })
    expect(request?.headers).toContainEqual(['authorization', 'Bearer webhook-secret'])
    expect(request?.headers.map(([header]) => header)).not.toContain('cookie')
    expect(skipped.status).toBe(401)
  })
})

describe('workflow events across bot hosts', () => {
  /** Serve `handler` over HTTP on `port`, as the binary does. One that rejects drops its connection. */
  const serve = async (
    handler: { fetch: (request: Request) => Promise<Response> },
    port: number,
  ) => {
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += String(chunk)
      const headers = new Headers()
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers.set(name, value)
      }
      const answer = await handler
        .fetch(
          new Request(`http://127.0.0.1:${port}${request.url}`, {
            method: request.method ?? 'GET',
            headers,
            ...(body === '' ? {} : { body }),
          }),
        )
        .catch(() => undefined)
      if (answer === undefined) return void request.socket.destroy()
      response.writeHead(answer.status).end(await answer.text())
    }).listen(port, '127.0.0.1')
    await once(server, 'listening')
    return server
  }

  it("runs a bot's events on its REST owner, in order, once the owner holds the bot", async () => {
    const ports = [await reservedPort(), await reservedPort()]
    const hosts = ports.map((port) => `http://127.0.0.1:${port}`)
    const [owner = '', other = ''] = hosts
    const botId = botOwnedBy(hosts, owner)
    const token = botToken(botId, 'private-secret')
    const ran: unknown[] = []
    // The owner's previous process still holds the bot for the first try.
    const own = vi.fn(async () => true).mockResolvedValueOnce(false)
    const servers = await Promise.all(
      hosts.map((self, index) =>
        serve(
          createBotHost({ hosts, secret: SECRET, self }, vi.fn(), {
            bots: { own },
            workflows: { dispatch: (event) => ran.push({ self, ...event }) },
          }),
          ports[index] ?? 0,
        ),
      ),
    )
    const log = vi.fn()

    // Host b's shard received them.
    const route = routeDispatches(
      { hosts, secret: SECRET, self: other },
      { bots: { own: async () => true, serves: () => false }, workflows: { dispatch: vi.fn() } },
      log,
    )
    const shardReceipt = Date.now() - 1_000
    // The shard's Gateway cache held the message the second one changes.
    const slice = { message: { id: '900000000000000001', content: 'before' } }
    for (const n of [1, 2, 3]) {
      route({
        botId,
        token,
        dispatch: { t: 'MESSAGE_CREATE', d: { n } },
        ...(n === 1 ? { receivedAt: shardReceipt } : {}),
        ...(n === 2 ? { slice } : {}),
      })
    }

    await vi.waitFor(() => expect(ran).toHaveLength(3))
    // Each carries when it was received, so the owner counts an interaction's wait from there,
    // and its cache slice.
    expect(ran).toEqual(
      [1, 2, 3].map((n) => ({
        self: owner,
        botId,
        token,
        dispatch: { t: 'MESSAGE_CREATE', d: { n } },
        receivedAt: n === 1 ? shardReceipt : expect.any(Number),
        ...(n === 2 ? { slice } : {}),
      })),
    )
    expect(log).not.toHaveBeenCalled()
    // A bot host never runs events for a bot it doesn't own.
    const refused = await fetch(`${other}/dispatch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'x-discord-bot-token': token },
      body: JSON.stringify({ t: 'MESSAGE_CREATE', d: {} }),
    })
    expect(refused.status).toBe(503)

    for (const server of servers) server.close()
  })

  it("offers an event again under the same ID when its owner's answer is lost", async () => {
    const ports = [await reservedPort(), await reservedPort()]
    const hosts = ports.map((port) => `http://127.0.0.1:${port}`)
    const [owner = '', other = ''] = hosts
    const botId = botOwnedBy(hosts, owner)
    const ids: unknown[] = []
    const host = createBotHost({ hosts, secret: SECRET, self: owner }, vi.fn(), {
      bots: { own: async () => true },
      workflows: { dispatch: ({ id }) => ids.push(id) },
    })
    // The owner takes each event, but its first answer never arrives.
    let answers = 0
    const server = await serve(
      {
        fetch: async (request) => {
          const answer = await host.fetch(request)
          answers += 1
          if (answers === 1) throw new Error('The connection dropped.')
          return answer
        },
      },
      ports[0] ?? 0,
    )
    const route = routeDispatches(
      { hosts, secret: SECRET, self: other },
      { bots: { own: async () => true, serves: () => false }, workflows: { dispatch: vi.fn() } },
      vi.fn(),
    )

    route({
      botId,
      token: botToken(botId),
      dispatch: { t: 'MESSAGE_CREATE', d: {} },
      id: 'session:7',
    })

    await vi.waitFor(() => expect(ids).toEqual(['session:7', 'session:7']), { timeout: 3_000 })
    server.close()
  })

  it('sends an owner from before slices the dispatch alone, never its slice', async () => {
    const ports = [await reservedPort(), await reservedPort()]
    const hosts = ports.map((port) => `http://127.0.0.1:${port}`)
    const [owner = '', other = ''] = hosts
    const botId = botOwnedBy(hosts, owner)
    const received: unknown[] = []
    // As the owner's version before slices: `/dispatch` hands its whole body to workflows, and
    // every other path is not found.
    const legacy = await serve(
      {
        fetch: async (request) => {
          if (new URL(request.url).pathname !== '/dispatch')
            return new Response(null, { status: 404 })
          received.push(await request.json())
          return new Response(null, { status: 204 })
        },
      },
      ports[0] ?? 0,
    )
    const route = routeDispatches(
      { hosts, secret: SECRET, self: other },
      { bots: { own: async () => true, serves: () => false }, workflows: { dispatch: vi.fn() } },
      vi.fn(),
    )
    const deleted = { id: '900000000000000001', channel_id: '1', guild_id: GUILD_ID }

    route({
      botId,
      token: botToken(botId),
      dispatch: { t: 'MESSAGE_DELETE', d: deleted },
      slice: { message: { ...deleted, content: 'deleted words' } },
    })

    await vi.waitFor(() => expect(received).toEqual([{ t: 'MESSAGE_DELETE', d: deleted }]))
    legacy.close()
  })

  it('waits to run its own shards’ events until the bot’s previous owner lets it go', async () => {
    const self = 'http://127.0.0.1:1'
    const botId = '345678901234567890'
    const ran: unknown[] = []
    // A host on an older list still holds the bot's REST traffic for the first try.
    const own = vi.fn(async () => true).mockResolvedValueOnce(false)
    const route = routeDispatches(
      { hosts: [self], secret: SECRET, self },
      {
        bots: { own, serves: () => false },
        workflows: { dispatch: (event) => ran.push(event.dispatch.d) },
      },
      vi.fn(),
    )

    route({ botId, token: botToken(botId), dispatch: { t: 'MESSAGE_CREATE', d: { n: 1 } } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(ran).toEqual([])
    await vi.waitFor(() => expect(ran).toEqual([{ n: 1 }]))
    expect(own).toHaveBeenCalledTimes(2)
  })

  it('runs the events still queued as its host closes, for a bot the host holds', async () => {
    const self = 'http://127.0.0.1:1'
    const botId = '345678901234567890'
    const storage = await inMemoryStorage()
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    let claims = 0
    /** Storage, which answers a claim of the bot only once the host is closing. */
    const claimLease: Storage['claimLease'] = async (name, ...rest) => {
      if (name.includes(botId)) {
        claims += 1
        await answered
      }
      return storage.claimLease(name, ...rest)
    }
    /** Whether the host takes the bot's events from other hosts while it drains. */
    const owned: boolean[] = []
    const bots = createBotRuntimes({
      vault: createTokenVault(Buffer.alloc(32, 1), storage),
      storage: { ...storage, claimLease },
      clock: manualClock(),
      log: () => {},
      self,
      discordFetch: async () => new Response(null, { status: 500 }),
      drain: async () => {
        owned.push(await bots.own(botId))
        answer()
        await route.settled()
      },
    })
    const ran: unknown[] = []
    const route = routeDispatches(
      { hosts: [self], secret: SECRET, self },
      { bots, workflows: { dispatch: (event) => ran.push(event.dispatch.d.n) } },
      vi.fn(),
      3_000,
    )
    for (const n of [1, 2]) {
      route({ botId, token: botToken(botId), dispatch: { t: 'MESSAGE_CREATE', d: { n } } })
    }
    // The first waits for the bot's lease, and the second for the first, when the host closes.
    await vi.waitFor(() => expect(claims).toBe(1))

    await bots.close()

    expect(ran).toEqual([1, 2])
    expect(owned).toEqual([false])
    await storage.close()
  })

  it('runs an interaction at once, while the bot’s earlier events still wait their turn', async () => {
    const self = 'http://127.0.0.1:1'
    const botId = '345678901234567890'
    const ran: unknown[] = []
    let letGo = () => {}
    // The first event's owner check hangs, holding up the bot's other events.
    const own = vi
      .fn(async () => true)
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          letGo = () => resolve(true)
        }),
      )
    const route = routeDispatches(
      { hosts: [self], secret: SECRET, self },
      {
        bots: { own, serves: () => false },
        workflows: { dispatch: (event) => ran.push(event.dispatch.t) },
      },
      vi.fn(),
    )

    route({ botId, token: botToken(botId), dispatch: { t: 'MESSAGE_CREATE', d: {} } })
    await vi.waitFor(() => expect(own).toHaveBeenCalledOnce())
    route({ botId, token: botToken(botId), dispatch: { t: 'INTERACTION_CREATE', d: {} } })
    await vi.waitFor(() => expect(ran).toEqual(['INTERACTION_CREATE']))
    letGo()
    await vi.waitFor(() => expect(ran).toEqual(['INTERACTION_CREATE', 'MESSAGE_CREATE']))
  })

  it("sends a guild's clicks in order, even when the first is held up, and commands at once", async () => {
    const self = 'http://127.0.0.1:1'
    const botId = '345678901234567890'
    const ran: unknown[] = []
    let letGo = () => {}
    // The first click's owner check hangs.
    const own = vi
      .fn(async () => true)
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          letGo = () => resolve(true)
        }),
      )
    const route = routeDispatches(
      { hosts: [self], secret: SECRET, self },
      {
        bots: { own, serves: () => false },
        workflows: { dispatch: (event) => ran.push(event.dispatch.d.id) },
      },
      vi.fn(),
    )
    const interaction = (id: string, type: number, guildId: string) =>
      route({
        botId,
        token: botToken(botId),
        dispatch: { t: 'INTERACTION_CREATE', d: { id, type, guild_id: guildId } },
      })

    interaction('click 1', 3, '1')
    await vi.waitFor(() => expect(own).toHaveBeenCalledOnce())
    interaction('click 2', 3, '1')
    interaction('other guild', 3, '2')
    interaction('command', 2, '1')
    await vi.waitFor(() => expect(ran).toEqual(expect.arrayContaining(['other guild', 'command'])))
    expect(ran).not.toContain('click 2')
    letGo()
    await vi.waitFor(() => expect(ran.slice(2)).toEqual(['click 1', 'click 2']))
  })

  it('gives up on a click its owner never answers once it could no longer start, so the next goes on', async () => {
    const received: unknown[] = []
    // The owner hangs on the first click and takes the rest.
    const owner = createServer((request, response) => {
      if (received.push(request.headers['x-textile-received-at']) > 1) response.end()
    })
    owner.listen(0, '127.0.0.1')
    await once(owner, 'listening')
    const url = `http://127.0.0.1:${(owner.address() as AddressInfo).port}`
    const other = 'http://127.0.0.1:1'
    const botId = botOwnedBy([url, other], url)
    const route = routeDispatches(
      { hosts: [url, other], secret: SECRET, self: other },
      { bots: { own: async () => true, serves: () => false }, workflows: { dispatch: vi.fn() } },
      vi.fn(),
    )
    const click = (receivedAt: number) =>
      route({
        botId,
        token: botToken(botId),
        dispatch: { t: 'INTERACTION_CREATE', d: { type: 3, guild_id: '1' } },
        receivedAt,
      })

    // The first click's two seconds to start are nearly up when its shard hands it over.
    const started = Date.now()
    click(started - 1_800)
    click(started)
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 2_000 })
    // Its offer was cut short at its deadline, not the five seconds an ordinary event gets.
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(received[1]).toBe(String(started))
    owner.closeAllConnections()
    owner.close()
  })

  it('drops the events a down owner missed once they are too old, rather than queueing them', async () => {
    const [port = 0] = [await reservedPort()]
    const owner = `http://127.0.0.1:${port}`
    const other = 'http://127.0.0.1:1'
    const botId = botOwnedBy([owner, other], owner)
    const token = botToken(botId, 'private-secret')
    const log = vi.fn()
    // Events older than a quarter second are dropped.
    const route = routeDispatches(
      { hosts: [owner, other], secret: SECRET, self: other },
      { bots: { own: async () => true, serves: () => false }, workflows: { dispatch: vi.fn() } },
      log,
      250,
    )
    for (let n = 0; n < 50; n += 1)
      route({ botId, token, dispatch: { t: 'MESSAGE_CREATE', d: { n } } })
    // The first is dropped at its retry, a second on, or untried if the worker reaches it past its
    // deadline; the rest, already too old, right after it.
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`Dropped bot ${botId}'s`)),
    )

    // The owner comes back: the next event goes straight through.
    const ran: unknown[] = []
    const server = await serve(
      createBotHost({ hosts: [owner, other], secret: SECRET, self: owner }, vi.fn(), {
        bots: { own: async () => true },
        workflows: { dispatch: (event) => ran.push(event.dispatch.d) },
      }),
      port,
    )
    route({ botId, token, dispatch: { t: 'MESSAGE_CREATE', d: { n: 50 } } })
    await vi.waitFor(() => expect(ran).toEqual([{ n: 50 }]))
    // The router logs once the owner's answer is back, which can be after the owner ran it.
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(expect.stringContaining('50 events were dropped')),
    )
    server.close()
  })

  it("runs a workflow route only once this host holds the bot's REST lease", async () => {
    const url = 'http://127.0.0.1:1'
    const botId = '345678901234567890'
    const serve = vi.fn<ServeRoute>(async () => new Response('accepted', { status: 202 }))
    // A host on an older list still serves the bot for the first request.
    const own = vi.fn(async () => true).mockResolvedValueOnce(false)
    const botHost = createBotHost({ hosts: [url], secret: SECRET, self: url }, vi.fn(), {
      bots: { own },
      route: serve,
    })
    const request = () =>
      botHost.fetch(
        new Request(`${url}/workflows/${botId}/deploys`, {
          method: 'POST',
          headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            method: 'POST',
            url: `https://relay.test/workflows/${botId}/deploys`,
          }),
        }),
      )

    const refused = await request()
    expect(refused.status).toBe(503)
    expect(serve).not.toHaveBeenCalled()
    expect((await request()).status).toBe(202)
  })
})
