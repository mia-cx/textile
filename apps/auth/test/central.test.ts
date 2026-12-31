import { createHash } from 'node:crypto'
import { createHandoff, ownerOf } from '@textile/bot-host'
import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  answerConsent,
  beginLogin,
  community,
  discordOAuth,
  finishLogin,
  grantOf,
  login,
  loginConfig,
  redeem,
  returnFromDiscord,
  siteLogin,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain, signInsPerCaller } from './workerd.ts'

/**
 * Central on the auth Worker, as `wrangler deploy --env staging` bundles it, in workerd: a signed-in
 * agent's `/mcp` requests and voice sockets reach the bot host that owns its bot. Discord is faked
 * in Node; bot hosts are a Worker standing in for the Tunnel and the pods behind it.
 */
const ORIGIN = 'https://staging.textile.test'
const HUMAN = '234567890123456789'
const SOMEONE = '222222222222222222'
const SECRET = 'a-bot-host-secret-of-at-least-32-characters'
const ACCESS = { clientId: 'access-id.access', clientSecret: 'access-secret' }

/** Bot hosts by name, as their own `BOT_HOSTS` lists them, and where the Worker reaches each. */
const HOSTS = {
  'http://textile-bot-host-0.textile-bot-host:3000': 'https://bot-host-0.test',
  // Holds another secret, as during a botched rotation.
  'http://textile-bot-host-1.textile-bot-host:3000': 'https://rejecting.test',
  // Its Tunnel hostname answers nothing.
  'http://textile-bot-host-2.textile-bot-host:3000': 'https://down.test',
  // Its Tunnel is connected, but cloudflared reaches no pod, so Cloudflare answers 502 itself.
  'http://textile-bot-host-3.textile-bot-host:3000': 'https://no-pod.test',
  // Its Tunnel has no connection, and Cloudflare answers 530 (error 1033) in JSON.
  'http://textile-bot-host-4.textile-bot-host:3000': 'https://no-tunnel.test',
  // Cloudflare answers for it in JSON, marked as its own error by its headers.
  'http://textile-bot-host-5.textile-bot-host:3000': 'https://edge-error.test',
}

/** A bot token for a bot the host named `name` owns. */
const tokenOwnedBy = (name: string) => {
  for (let id = 345678901234567890n; ; id += 1n) {
    if (ownerOf(Object.keys(HOSTS), String(id)) !== name) continue
    return { id: String(id), token: `${Buffer.from(String(id)).toString('base64')}.G1x2y3.private` }
  }
}
type Bot = ReturnType<typeof tokenOwnedBy>
const [SERVING, REJECTING, DOWN, NO_POD, NO_TUNNEL, EDGE_ERROR] = Object.keys(HOSTS).map(
  tokenOwnedBy,
) as [Bot, Bot, Bot, Bot, Bot, Bot]
/** Bots whose owner Cloudflare can't reach, whichever way it says so. */
const UNREACHABLE = [DOWN, NO_POD, NO_TUNNEL, EDGE_ERROR]

/**
 * The network the Worker sends to: Discord goes to the fake in Node, and each bot host answers
 * with what it received, as a bot host would see central's requests.
 */
const NETWORK = `
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.hostname === 'discord.com') return env.DISCORD.fetch(request)
    if (url.hostname === 'down.test') throw new Error('No Tunnel connection')
    if (url.hostname === 'no-pod.test')
      return new Response('<html><body>Bad gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } })
    if (url.hostname === 'no-tunnel.test')
      return Response.json({ error_code: 1033, error_name: 'argo_tunnel_error' }, { status: 530 })
    if (url.hostname === 'edge-error.test')
      return Response.json({ error_code: 522 }, { status: 522, headers: { 'cf-error-type': '52x', 'cf-error-origin': 'edge' } })
    // Wherever a redirect points, a request that follows it lands here, carrying what it carried.
    if (url.hostname === 'elsewhere.test') return Response.json({ followed: true })
    if (url.hostname === 'rejecting.test' || request.headers.get('authorization') !== 'Bearer ${SECRET}')
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    const seen = {
      host: url.hostname,
      path: url.pathname + url.search,
      actor: request.headers.get('x-discord-mcp-actor'),
      token: request.headers.get('x-discord-bot-token'),
      access: request.headers.get('cf-access-client-id'),
      cookie: request.headers.get('cookie'),
    }
    if (url.pathname === '/voice') {
      // What the bot host checks again while the socket is open.
      seen.grant = request.headers.get('x-discord-mcp-grant')
      if (url.searchParams.has('moved'))
        return Response.json({ error: 'bot_moved' }, { status: 503, headers: { 'retry-after': '1', 'x-host-only': 'yes' } })
      if (url.searchParams.has('redirect'))
        return new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/voice' } })
      const { 0: client, 1: server } = new WebSocketPair()
      server.accept()
      server.send(JSON.stringify(seen))
      server.addEventListener('message', (event) => {
        if (event.data === 'leave') server.close(1001, 'The bot went offline.')
        else if (typeof event.data === 'string') server.send('heard ' + event.data)
        else new Response(event.data).arrayBuffer().then((bytes) => server.send(bytes))
      })
      return new Response(null, { status: 101, webSocket: client })
    }
    if (url.pathname.startsWith('/workflows/')) {
      const { method, url: called, headers, body } = await request.json()
      // A workflow's fetch handler may answer any status, 530 included, in JSON.
      if (headers.some(([name, value]) => name === 'x-test-answer' && value === '530'))
        return Response.json({ answered: 'by the workflow' }, { status: 530 })
      return Response.json(
        { ...seen, method, called, headers, body: atob(body) },
        { status: 201, headers: { 'set-cookie': 'session=host' } },
      )
    }
    // The bot host's own failure, such as Discord being down, which its agent must see as it is.
    if (request.headers.has('x-test-discord-down'))
      return Response.json({ error: 'discord_unavailable' }, { status: 502 })
    return Response.json({ ...seen, body: await request.text() }, { status: 202 })
  },
}
`

const oauth = discordOAuth()
let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let accessToken: string

/** How many sign-in requests one caller may make here a minute. */
const SIGN_IN_LIMIT = 20
/** Counts up, so each request comes from an address of its own unless it names one. */
let callers = 0
const central = {
  fetch: async (request: Request) => {
    const sent = await plain(request)
    callers += 1
    const response = await mf.dispatchFetch(request.url, {
      ...sent,
      headers: { 'cf-connecting-ip': `caller-${callers}`, ...sent.headers },
      redirect: 'manual',
    })
    return new Response(response.body, response)
  },
}

/** An agent's MCP request, signed in, as `bot`; `headers` may name another login. */
const mcp = (token: string, headers: Record<string, string> = {}) =>
  central.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-discord-bot-token': token,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
  )

/** An agent's voice socket, signed in, as `token`. */
const voice = async (token: string, query = '?codec=opus', login = accessToken) =>
  mf.dispatchFetch(`${ORIGIN}/voice${query}`, {
    headers: {
      upgrade: 'websocket',
      authorization: `Bearer ${login}`,
      'x-discord-bot-token': token,
    },
  })

beforeAll(async () => {
  const [bundled] = await Promise.all([
    bundle('auth'),
    (async () => {
      server = await storageServer()
    })(),
  ])
  storage = await server.connect()
  const shared = {
    compatibilityDate: bundled.compatibilityDate,
    compatibilityFlags: bundled.compatibilityFlags,
  }
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          ...shared,
          name: 'central',
          ...bundled,
          ratelimits: signInsPerCaller(SIGN_IN_LIMIT),
          bindings: {
            PUBLIC_BASE_URL: ORIGIN,
            DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
            DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
            OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
            DISCORD_OAUTH_ALLOWED_USER_IDS: `${HUMAN},${SOMEONE}`,
            DISCORD_COMMUNITY_GUILD_ID: community.guildId,
            DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
            DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
            BOT_HOSTS: HOSTS,
            BOT_HOST_SECRET: SECRET,
            BOT_HOST_ACCESS_CLIENT_ID: ACCESS.clientId,
            BOT_HOST_ACCESS_CLIENT_SECRET: ACCESS.clientSecret,
            STORAGE_SECRET: server.connection.secret,
          },
          serviceBindings: {
            STORAGE: { external: { address: new URL(server.connection.url).host, http: {} } },
          },
          outboundService: 'network',
        },
        {
          ...shared,
          name: 'network',
          modules: true,
          script: NETWORK,
          serviceBindings: {
            DISCORD: async (request: Request) => oauth.fetch(request.url, await plain(request)),
          },
        },
      ],
    }),
  )
  await mf.ready
  oauth.state.scope = 'identify guilds.join'
  accessToken = (await login(central, ORIGIN)).tokens.access_token
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

describe('central on the auth Worker', () => {
  it("forwards an agent's MCP request to its bot's owner, as central, for the signed-in person", async () => {
    const response = await mcp(SERVING.token, {
      cookie: 'session=private',
      'x-discord-mcp-actor': '999999999999999999',
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({
      host: 'bot-host-0.test',
      path: '/mcp',
      actor: HUMAN,
      token: SERVING.token,
      access: ACCESS.clientId,
      cookie: null,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
  })

  it('asks storage for a bot host to bring the bot online, with its token sealed for bot hosts, even when its owner is down', async () => {
    await mcp(DOWN.token)
    const taken: Array<{ botId: string; handoff: string | null }> = []
    await expect
      .poll(async () => {
        taken.push(...(await storage.takeBotRequests()))
        return taken.find(({ botId }) => botId === DOWN.id)
      })
      .toBeDefined()
    const { handoff } = taken.find(({ botId }) => botId === DOWN.id) ?? {}
    expect(createHandoff(SECRET).open(DOWN.id, handoff ?? '')).toBe(DOWN.token)
  })

  it('answers 503 to retry when the owner is unreachable, and 502 when it refuses central', async () => {
    for (const bot of UNREACHABLE) {
      const unreachable = await mcp(bot.token)
      expect(unreachable.status).toBe(503)
      expect(unreachable.headers.get('retry-after')).toBe('1')
      expect(await unreachable.json()).toEqual({ error: 'bot_host_unavailable' })
    }
    const rejected = await mcp(REJECTING.token)
    expect(rejected.status).toBe(502)
    expect(await rejected.json()).toEqual({ error: 'bot_host_rejected_central' })
  })

  it("passes on the bot host's own failures as they are", async () => {
    const failed = await mcp(SERVING.token, { 'x-test-discord-down': '1' })
    expect(failed.status).toBe(502)
    expect(await failed.json()).toEqual({ error: 'discord_unavailable' })
  })

  it('refuses a request without a login, a bot token, or from another origin, before any bot host', async () => {
    const unsigned = await central.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'x-discord-bot-token': SERVING.token },
      }),
    )
    expect(unsigned.status).toBe(401)
    expect(unsigned.headers.get('www-authenticate')).toContain('resource_metadata=')
    expect((await mcp('not-a-bot-token')).status).toBe(403)
    const foreign = await mcp(SERVING.token, { origin: 'https://elsewhere.test' })
    expect(foreign.status).toBe(403)
    expect(await foreign.json()).toEqual({ error: 'invalid_origin' })
  })

  it('stops one caller’s sign-ins past the limit before they reach Discord, and nobody else’s', async () => {
    const from = (address: string, path: string, init: RequestInit = {}) =>
      central.fetch(
        new Request(`${ORIGIN}${path}`, {
          ...init,
          headers: { ...init.headers, 'cf-connecting-ip': address },
        }),
      )
    const { discordUrl, cookie } = await beginLogin(central, ORIGIN)
    const callback = `/auth/discord/callback?${new URLSearchParams({
      state: discordUrl.searchParams.get('state') ?? '',
      code: 'discord-single-use-code',
      iss: 'https://discord.com',
    })}`
    const back = (address: string) => from(address, callback, { headers: { cookie } })

    // One caller, from as many addresses of its /64 as it likes.
    const spent = await Promise.all(
      Array.from({ length: SIGN_IN_LIMIT }, (_, host) =>
        from(`2001:db8:1:2::${host + 1}`, '/authorize'),
      ),
    )
    expect(new Set(spent.map(({ status }) => status))).toEqual(new Set([400]))

    const before = oauth.calls.length
    const refused = [
      await back('2001:db8:1:2:ffff::1'),
      await from('2001:db8:1:2::1', '/authorize'),
      await from('2001:db8:1:2::1', '/register', { method: 'POST', body: '{}' }),
      await from('2001:db8:1:2::1', '/token', { method: 'POST', body: 'grant_type=x' }),
    ]
    expect(refused.map(({ status }) => status)).toEqual([429, 429, 429, 429])
    expect(refused[0]?.headers.get('retry-after')).toBe('60')
    expect(oauth.calls).toHaveLength(before)

    expect((await back('2001:db8:1:3::1')).status).toBe(200)
    expect(oauth.calls.length).toBeGreaterThan(before)
  })

  it('serves its health and `/mcp` metadata', async () => {
    expect(await (await central.fetch(new Request(`${ORIGIN}/health/ready`))).json()).toEqual({
      ok: true,
    })
    const metadata = await central.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`),
    )
    expect(await metadata.json()).toMatchObject({ resource: `${ORIGIN}/mcp` })
  })

  it("joins the agent's voice socket to its bot's owner, both ways, until the owner closes it", async () => {
    const response = await voice(SERVING.token)
    expect(response.status).toBe(101)
    const socket = response.webSocket
    if (socket === null) throw new Error('No WebSocket')
    /** Text as it came, and binary as its bytes, whichever type the socket delivers it as. */
    const messages: Array<string | Array<number>> = []
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.addEventListener('close', (event) => resolve(event)),
    )
    socket.addEventListener('message', ({ data }) =>
      messages.push(
        typeof data === 'string'
          ? data
          : [
              ...(data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
            ],
      ),
    )
    socket.accept()
    socket.send('hello')
    socket.send(new Uint8Array([1, 2, 3]))
    await expect.poll(() => messages.length).toBe(3)
    expect(JSON.parse(messages[0] as string)).toEqual({
      host: 'bot-host-0.test',
      path: '/voice?codec=opus',
      actor: HUMAN,
      token: SERVING.token,
      access: ACCESS.clientId,
      cookie: null,
      grant: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
    expect(messages[1]).toBe('heard hello')
    // Audio is binary both ways.
    expect(messages[2]).toEqual([1, 2, 3])
    socket.send('leave')
    expect(await closed).toMatchObject({ code: 1001, reason: 'The bot went offline.' })
  })

  it("passes on the owner's refusal of a voice socket, and refuses one that isn't a WebSocket", async () => {
    const moved = await voice(SERVING.token, '?moved')
    expect(moved.status).toBe(503)
    expect(moved.headers.get('retry-after')).toBe('1')
    expect(moved.headers.get('x-host-only')).toBeNull()
    expect(await moved.json()).toEqual({ error: 'bot_moved' })
    expect((await voice(REJECTING.token)).status).toBe(502)
    for (const bot of UNREACHABLE) {
      const unreachable = await voice(bot.token)
      expect(unreachable.status).toBe(503)
      expect(unreachable.headers.get('retry-after')).toBe('1')
    }
    const plainGet = await central.fetch(new Request(`${ORIGIN}/voice`))
    expect(plainGet.status).toBe(426)
  })

  it("forwards an anonymous workflow route to its bot's owner, with its caller's own credentials", async () => {
    const response = await central.fetch(
      new Request(`${ORIGIN}/workflows/${SERVING.id}/hook/deep?x=1`, {
        method: 'POST',
        headers: { authorization: 'Bearer caller-own-secret', 'content-type': 'text/plain' },
        body: 'payload',
      }),
    )
    expect(response.status).toBe(201)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('content-security-policy')).toBe('sandbox')
    const seen = await response.json()
    expect(seen).toMatchObject({
      host: 'bot-host-0.test',
      path: `/workflows/${SERVING.id}/hook`,
      access: ACCESS.clientId,
      method: 'POST',
      called: `${ORIGIN}/workflows/${SERVING.id}/hook/deep?x=1`,
      body: 'payload',
    })
    expect(seen.headers).toContainEqual(['authorization', 'Bearer caller-own-secret'])
    // A bare JSON 530 could be the workflow's own answer, so only Cloudflare's marked or non-JSON
    // errors count as the hop's on a route.
    for (const bot of [DOWN, NO_POD, EDGE_ERROR]) {
      const unreachable = await central.fetch(new Request(`${ORIGIN}/workflows/${bot.id}/hook`))
      expect(unreachable.status).toBe(503)
      expect(unreachable.headers.get('retry-after')).toBe('1')
    }
  })

  it("passes on a workflow's own 530, which /mcp and /voice would take for a disconnected Tunnel", async () => {
    const answered = await central.fetch(
      new Request(`${ORIGIN}/workflows/${SERVING.id}/hook`, {
        headers: { 'x-test-answer': '530' },
      }),
    )
    expect(answered.status).toBe(530)
    expect(await answered.json()).toEqual({ answered: 'by the workflow' })
    // The same bare JSON 530 from the hop to a bot host, on /mcp, asks the agent to retry.
    expect((await mcp(NO_TUNNEL.token)).status).toBe(503)
  })

  it('never follows a redirect from the owner, which would carry the bot token elsewhere', async () => {
    const redirected = await voice(SERVING.token, '?redirect')
    expect(redirected.status).toBe(502)
    expect(await redirected.json()).toEqual({ error: 'bot_host_redirected' })
  })

  it("lists a bot in its agent's person's dashboard while the token they called with is stored", async () => {
    const dashboard = (headers: Record<string, string> = {}) =>
      central.fetch(new Request(`${ORIGIN}/api/dashboard/bots`, { headers }))
    const signedIn = { authorization: `Bearer ${await siteLogin(central, ORIGIN)}` }
    const mark = (token: string) => createHash('sha256').update(token).digest('base64url')
    const listed = async () =>
      ((await (await dashboard(signedIn)).json()) as { bots: unknown }).bots

    await storage.storeSealedToken(EDGE_ERROR.id, 'sealed-a', mark(EDGE_ERROR.token))
    await mcp(EDGE_ERROR.token)
    // Without a broker to ask Discord, it lists by ID, with Discord's default avatar.
    await expect.poll(listed).toEqual([
      {
        id: EDGE_ERROR.id,
        name: null,
        avatarUrl: expect.stringMatching(
          /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/\d\.png$/,
        ),
        running: false,
        shards: [],
        kept: false,
        refused: false,
        role: 'manage',
      },
    ])

    // A new token, until its person's agent calls with it, lapses the link.
    await storage.storeSealedToken(EDGE_ERROR.id, 'sealed-b', 'another-mark')
    expect(await listed()).toEqual([])

    expect((await dashboard()).status).toBe(401)
    expect((await dashboard({ ...signedIn, origin: ORIGIN })).status).toBe(403)
  })
})

describe('connected agents', () => {
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
  /** The dashboard's agents for whoever `token` signs in. */
  const agents = async (token: string) => {
    const response = await central.fetch(
      new Request(`${ORIGIN}/api/dashboard/agents`, { headers: bearer(token) }),
    )
    expect(response.status).toBe(200)
    return ((await response.json()) as { agents: Array<Record<string, unknown>> }).agents
  }
  const revoke = (token: string, id: unknown) =>
    central.fetch(
      new Request(`${ORIGIN}/api/dashboard/agents/${id}/revoke`, {
        method: 'POST',
        headers: bearer(token),
      }),
    )
  /** The site signing `userId` in, by its own callback. */
  const siteSession = async (userId = HUMAN) => {
    oauth.state.userId = userId
    return siteLogin(central, ORIGIN)
  }
  /** Connects an agent named `name`, resolving its credentials and the ID it's listed by. */
  const connect = async (site: string, name: string) => {
    const started = await beginLogin(central, ORIGIN, undefined, name)
    const { params } = await finishLogin(central, started)
    const id = (await agents(site)).find((agent) => agent.name === name)?.id
    return { params, id, clientId: started.clientId }
  }

  it('lists an agent once connected, with the bots it used, and never the site itself', async () => {
    const site = await siteSession()
    const { params } = await connect(site, 'Lister')
    const listed = async () => (await agents(site)).filter(({ name }) => name === 'Lister')
    expect(await listed()).toEqual([
      {
        id: expect.any(String),
        name: 'Lister',
        connectedAt: expect.any(String),
        lastUsedAt: null,
        bots: [],
      },
    ])
    const redeemed = await redeem(central, params, ORIGIN)
    const { access_token } = (await redeemed.json()) as { access_token: string }
    expect((await mcp(SERVING.token, bearer(access_token))).status).toBe(202)
    expect(await listed()).toMatchObject([{ lastUsedAt: expect.any(String), bots: [SERVING.id] }])

    // Signing in to the site connected no agent, and its session can't act as one nobody could revoke.
    expect((await agents(site)).map(({ name }) => name)).not.toContain('Textile')
    expect((await mcp(SERVING.token, bearer(site))).status).toBe(403)
  })

  it('lists the bot an agent used through its voice socket alone', async () => {
    const site = await siteSession()
    const { params } = await connect(site, 'Voice only')
    const { access_token } = (await (await redeem(central, params, ORIGIN)).json()) as {
      access_token: string
    }
    const socket = (await voice(SERVING.token, undefined, access_token)).webSocket
    socket?.accept()
    await expect
      .poll(async () => (await agents(site)).find(({ name }) => name === 'Voice only')?.bots)
      .toHaveLength(1)
    socket?.close()
  })

  it("refuses a revoked agent's very next request, voice socket, and refresh, and leaves the rest", async () => {
    const site = await siteSession()
    const { params, id, clientId } = await connect(site, 'Revoked')
    const redeemed = await redeem(central, params, ORIGIN)
    const tokens = (await redeemed.json()) as { access_token: string; refresh_token: string }
    expect((await mcp(SERVING.token, bearer(tokens.access_token))).status).toBe(202)

    expect((await revoke(site, id)).status).toBe(200)
    const refused = await mcp(SERVING.token, bearer(tokens.access_token))
    expect(refused.status).toBe(401)
    expect(refused.headers.get('www-authenticate')).toContain('invalid_token')
    expect((await voice(SERVING.token, undefined, tokens.access_token)).status).toBe(401)
    const refresh = await redeem(
      central,
      {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
        resource: `${ORIGIN}/mcp`,
      },
      ORIGIN,
    )
    expect(refresh.status).toBe(400)
    expect(await refresh.json()).toMatchObject({ error: 'invalid_grant' })
    expect((await agents(site)).map((agent) => agent.id)).not.toContain(id)
    // Another agent of the same person carries on.
    expect((await mcp(SERVING.token)).status).toBe(202)
  })

  it('redeems no code for an agent revoked first, not even one from answering its consent again', async () => {
    const site = await siteSession()
    const started = await beginLogin(central, ORIGIN, undefined, 'Hasty')
    const { response } = await returnFromDiscord(central, started)
    const consent = grantOf(await response.text())
    /** Presses Connect on the one consent page, and redeems the code it gives. */
    const answer = async () => {
      const connected = await answerConsent(central, started, consent, 'allow')
      const code = new URL(connected.headers.get('location') ?? '').searchParams.get('code') ?? ''
      return () =>
        redeem(
          central,
          {
            grant_type: 'authorization_code',
            code,
            code_verifier: started.verifier,
            client_id: started.clientId,
            redirect_uri: started.redirect,
            resource: `${ORIGIN}/mcp`,
          },
          ORIGIN,
        )
    }
    const redeemFirst = await answer()
    const hasty = (await agents(site)).filter(({ name }) => name === 'Hasty')
    expect(hasty).toHaveLength(1)
    expect((await revoke(site, hasty[0]?.id)).status).toBe(200)
    expect((await redeemFirst()).status).toBe(400)
    expect((await (await answer())()).status).toBe(400)
    expect((await agents(site)).filter(({ name }) => name === 'Hasty')).toEqual([])
  })

  it("shows and revokes nobody else's agents", async () => {
    const site = await siteSession()
    const { params, id } = await connect(site, 'Private')
    const redeemed = await redeem(central, params, ORIGIN)
    const { access_token } = (await redeemed.json()) as { access_token: string }

    const stranger = await siteSession(SOMEONE)
    expect(await agents(stranger)).toEqual([])
    expect((await revoke(stranger, id)).status).toBe(404)
    oauth.state.userId = HUMAN
    expect((await mcp(SERVING.token, bearer(access_token))).status).toBe(202)
  })
})
