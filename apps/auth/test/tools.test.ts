import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  community,
  discordOAuth,
  login,
  loginConfig,
  siteLogin,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain } from './workerd.ts'

/**
 * The Discord API tools on central's Worker: the auth Worker and the broker as wrangler bundles them
 * for staging, in workerd. Discord's API is a fake that records each call; sign-in is the Node fake;
 * the bot host answers whatever central forwards to it.
 */
const ORIGIN = 'https://staging.textile.test'
const HUMAN = '234567890123456789'
const TOGETHER = '222222222222222222'
const MANY = '333333333333333333'
const SECRET = 'a-bot-host-secret-of-at-least-32-characters'
const BOT = { id: '345678901234567890', username: 'Textile Test' }
const PREFIX = Buffer.from(BOT.id).toString('base64')
const TOKEN = `${PREFIX}.G1x2y3.private-real`
const CHANNEL = '123456789012345678'

/**
 * The network both Workers send to. Discord's API answers the bot's own token and refuses any
 * other with 401; the community bot and the sign-in go to the fake in Node; the bot host records
 * what central forwards. `https://calls.test/` lists both.
 */
const NETWORK = `
const discordCalls = []
const forwarded = []
let arrived = 0
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.hostname === 'calls.test') return Response.json({ discord: discordCalls, forwarded, arrived })
    if (url.hostname === 'bot-host.test') {
      // Counted on arrival, so a request cut off or unparsable still shows it reached a bot host.
      arrived += 1
      const body = await request.text()
      forwarded.push(JSON.parse(body).method)
      return Response.json({ jsonrpc: '2.0', id: 1, result: { forwarded: true } })
    }
    const authorization = request.headers.get('authorization') ?? ''
    if (url.hostname !== 'discord.com' || !authorization.startsWith('Bot ${PREFIX}'))
      return env.DISCORD.fetch(request)
    const route = url.pathname.replace('/api/v10', '')
    const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.text()
    discordCalls.push({ method: request.method, route, token: authorization.slice(4), body: body ?? null })
    if (authorization !== 'Bot ${TOKEN}')
      return Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
    if (route === '/users/@me') return Response.json({ id: '${BOT.id}', username: '${BOT.username}', bot: true })
    if (route === '/channels/${CHANNEL}/messages' && request.method === 'POST')
      return Response.json({ id: '999999999999999999', ...JSON.parse(body) })
    return Response.json({ message: 'Unknown', code: 10003 }, { status: 404 })
  },
}
`

const oauth = discordOAuth()
let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let accessToken: string
/** Two other people's agents, who send tokens Discord refuses, and one's login on the site. */
let together: string
let many: string
let manySite: string

const central = {
  fetch: async (request: Request) => {
    const response = await mf.dispatchFetch(request.url, {
      ...(await plain(request)),
      redirect: 'manual',
    })
    return new Response(response.body, response)
  },
}

/** One MCP message as an agent sends it, signed in by `bearer`, as `token`. */
const send = (
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  bearer = accessToken,
) =>
  central.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'x-discord-bot-token': token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-method': method,
        'mcp-protocol-version': '2026-07-28',
        ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
          ...params,
        },
      }),
    }),
  )

const call = (token: string, name: string, args: Record<string, unknown>, bearer?: string) =>
  send(token, 'tools/call', { name, arguments: args }, bearer)

const calls = async () =>
  (await (await mf.getWorker('network')).fetch('https://calls.test/')).json() as Promise<{
    discord: Array<{ method: string; route: string; token: string; body: string | null }>
    forwarded: Array<string>
    arrived: number
  }>

beforeAll(async () => {
  const [auth, broker, started] = await Promise.all([
    bundle('auth'),
    bundle('broker'),
    storageServer(),
  ])
  server = started
  const unused = async () => new Response('Not used by agent calls', { status: 503 })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'central',
          ...auth,
          bindings: {
            PUBLIC_BASE_URL: ORIGIN,
            DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
            DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
            OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
            DISCORD_OAUTH_ALLOWED_USER_IDS: [HUMAN, TOGETHER, MANY].join(','),
            DISCORD_COMMUNITY_GUILD_ID: community.guildId,
            DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
            DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
            BOT_HOSTS: {
              'http://textile-bot-host-0.textile-bot-host:3000': 'https://bot-host.test',
            },
            BOT_HOST_SECRET: SECRET,
            STORAGE_SECRET: server.connection.secret,
            TOOLS_ON_WORKER: 'all',
            BUNDLER_SECRET: 'unused',
            DISPATCH_SECRET: 'unused',
          },
          serviceBindings: {
            STORAGE: { external: { address: new URL(server.connection.url).host, http: {} } },
            BUNDLER: unused,
            DISPATCH: unused,
          },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: 'network',
        },
        {
          name: 'broker',
          ...broker,
          bindings: {
            STORAGE_SECRET: 'unused',
            BOT_TOKEN_KEY: Buffer.alloc(32).toString('base64'),
            WORKFLOW_SECRET_KEY: Buffer.alloc(32).toString('base64'),
            PLATFORM_ZONE: 'textile.test',
          },
          serviceBindings: { STORAGE: unused },
          durableObjects: { BOT: 'Bot' },
          outboundService: 'network',
        },
        {
          compatibilityDate: auth.compatibilityDate,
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
  oauth.state.userId = TOGETHER
  together = (await login(central, ORIGIN)).tokens.access_token
  oauth.state.userId = MANY
  many = (await login(central, ORIGIN)).tokens.access_token
  manySite = await siteLogin(central, ORIGIN)
  oauth.state.userId = HUMAN
  accessToken = (await login(central, ORIGIN)).tokens.access_token
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await server?.close()
})

describe('Discord API tools on central', () => {
  it('runs them on the Worker, calling Discord through the broker with the agent’s token', async () => {
    const before = await calls()
    const response = await call(TOKEN, 'discord_api_read', { operationId: 'get_my_user' })
    expect(response.status).toBe(200)
    const { result } = await response.json()
    expect(result.structuredContent.data).toMatchObject({ id: BOT.id, username: BOT.username })
    const after = await calls()
    // Checked once, then called, both as the agent's token; the bot host heard nothing.
    expect(after.discord.slice(before.discord.length)).toEqual([
      { method: 'GET', route: '/users/@me', token: TOKEN, body: null },
      { method: 'GET', route: '/users/@me', token: TOKEN, body: null },
    ])
    expect(after.forwarded).toEqual(before.forwarded)
  })

  it('checks request bodies with the validators compiled at build time, before Discord sees them', async () => {
    const before = (await calls()).discord.length
    const refused = await call(TOKEN, 'discord_api_write', {
      operationId: 'create_message',
      path: { channel_id: CHANNEL },
      body: { content: 5 },
    })
    const { result: refusal } = await refused.json()
    expect(refusal.isError).toBe(true)
    expect(JSON.stringify(refusal.content)).toContain('body.content: must be string')
    expect((await calls()).discord.slice(before).map(({ method }) => method)).toEqual(['GET'])

    const sent = await call(TOKEN, 'discord_api_write', {
      operationId: 'create_message',
      path: { channel_id: CHANNEL },
      body: { content: 'hello' },
    })
    const { result } = await sent.json()
    expect(result.structuredContent.data).toMatchObject({ content: 'hello' })
    expect((await calls()).discord.at(-1)).toMatchObject({
      method: 'POST',
      route: `/channels/${CHANNEL}/messages`,
      token: TOKEN,
      body: JSON.stringify({ content: 'hello' }),
    })
  })

  it('refuses a forged token as a bot host does, without tripping the bot’s rate guard', async () => {
    // More rejections than the 25 the bot's guard allows, were they counted against it.
    for (let attempt = 0; attempt < 27; attempt += 1) {
      const forged = await call(`${PREFIX}.G1x2y3.forged-${attempt}`, 'discord_api_read', {
        operationId: 'get_my_user',
      })
      expect(forged.status).toBe(403)
      expect(await forged.json()).toMatchObject({ error: 'invalid_bot_token' })
    }
    const real = await call(TOKEN, 'discord_api_read', { operationId: 'get_my_user' })
    expect((await real.json()).result.structuredContent.data).toMatchObject({ id: BOT.id })
  })

  describe('someone sending token after token that Discord refuses', () => {
    /** As many as `NEW_TOKENS_PER_PERSON` in the broker's wrangler.jsonc allows a minute. */
    const LIMIT = 30
    const forged = (name: string) => `${PREFIX}.G1x2y3.${name}`
    const checksOf = async (token: string) =>
      (await calls()).discord.filter((call) => call.token.startsWith(token)).length

    // Discord's fake says whose login it is by who is signed in now.
    afterEach(() => {
      oauth.state.userId = HUMAN
    })

    it('counts requests sent together with one token as one', async () => {
      oauth.state.userId = TOGETHER
      const token = forged('together')
      const answers = await Promise.all(
        Array.from({ length: LIMIT + 10 }, () => send(token, 'tools/list', {}, together)),
      )
      expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([403]))
      expect(await checksOf(token)).toBeGreaterThan(0)
    })

    it('is stopped before Discord hears of more, whichever way they are sent', async () => {
      oauth.state.userId = MANY
      for (let sent = 0; sent < LIMIT; sent += 1)
        await send(forged(`many-${sent}`), 'tools/list', {}, many)
      expect(await checksOf(forged('many-'))).toBe(LIMIT)

      const { discord, arrived } = await calls()
      const headers = (token: string) => ({
        authorization: `Bearer ${many}`,
        'x-discord-bot-token': token,
      })
      const upgrade = { upgrade: 'websocket' }
      const refused = [
        await call(forged('api'), 'discord_api_read', { operationId: 'get_my_user' }, many),
        await call(forged('tool'), 'discord_voice_join', { guildId: '1', channelId: '1' }, many),
        await mf.dispatchFetch(`${ORIGIN}/voice?codec=opus`, {
          headers: { ...headers(forged('voice')), ...upgrade },
        }),
        await mf.dispatchFetch(`${ORIGIN}/agents/helper`, {
          headers: { ...headers(forged('agent')), ...upgrade },
        }),
      ]
      expect(refused.map(({ status }) => status)).toEqual([429, 429, 429, 429])
      expect(refused.map((answer) => answer.headers.get('retry-after'))).toEqual(
        Array(refused.length).fill('60'),
      )
      const pasted = await central.fetch(
        new Request(`${ORIGIN}/api/dashboard/tokens`, {
          method: 'POST',
          headers: { authorization: `Bearer ${manySite}`, 'content-type': 'application/json' },
          body: JSON.stringify({ token: forged('pasted') }),
        }),
      )
      expect(pasted.status).toBe(422)
      expect(await pasted.json()).toEqual({
        error: "Discord couldn't be asked about that token. Try again in a minute.",
      })
      expect(await calls()).toMatchObject({ discord, arrived })

      // They aren't held up with a token Discord accepted, nor is anyone else with a new one.
      expect((await send(TOKEN, 'tools/list', {}, many)).status).toBe(200)
      oauth.state.userId = HUMAN
      expect((await send(forged('other'), 'tools/list')).status).toBe(403)
    })
  })

  it('answers a plain tools/call, as the runbook sends one with curl', async () => {
    const response = await central.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'x-discord-bot-token': TOKEN,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'discord_api_read', arguments: { operationId: 'get_my_user' } },
        }),
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toContain(BOT.username)
  })

  describe('a body past the MCP SDK’s 4 MiB limit', () => {
    const LIMIT = 4 * 1024 * 1024
    const CHUNK = new Uint8Array(64 * 1024).fill(0x20)
    const headers = () => ({
      authorization: `Bearer ${accessToken}`,
      'x-discord-bot-token': TOKEN,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    })
    const refused = async (response: Response) => {
      expect(response.status).toBe(413)
      expect(await response.json()).toMatchObject({ error: { message: /Payload Too Large/ } })
    }

    it('is refused by its Content-Length, and reaches no bot host', async () => {
      const before = (await calls()).arrived
      const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { ...headers(), 'content-length': String(LIMIT + 1) },
        body: ' '.repeat(LIMIT + 1),
      })
      await refused(response as unknown as Response)
      expect((await calls()).arrived).toBe(before)
    })

    it('is refused once the limit has arrived, when it is streamed without a length', async () => {
      // Twice the limit, streamed: an unbounded read would take it all and pass it on.
      let sent = 0
      const endless = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (sent > 2 * LIMIT) return controller.close()
          sent += CHUNK.byteLength
          controller.enqueue(CHUNK)
        },
      })
      const before = (await calls()).arrived
      // Central stops reading at the limit, so the upload may be cut off before its 413 arrives,
      // or while its body is read. The client sees EPIPE when it writes to the closed connection first.
      const cutOff = (error: unknown) =>
        expect(error).toMatchObject({
          cause: { code: expect.stringMatching(/^(ECONNRESET|EPIPE)$/) },
        })
      const response = await mf
        .dispatchFetch(`${ORIGIN}/mcp`, {
          method: 'POST',
          headers: headers(),
          body: endless,
          duplex: 'half',
        })
        .catch((error: unknown) => {
          cutOff(error)
          return undefined
        })
      if (response !== undefined) {
        expect(response.status).toBe(413)
        await (response as unknown as Response)
          .json()
          .then(
            (body) => expect(body).toMatchObject({ error: { message: /Payload Too Large/ } }),
            cutOff,
          )
      }
      expect((await calls()).arrived).toBe(before)
    })
  })
})
