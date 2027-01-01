import { createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  answerConsent,
  beginLogin,
  community,
  discordOAuth,
  grantOf,
  loginConfig,
  redeem,
  returnFromDiscord,
  siteLogin,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain } from './workerd.ts'

/**
 * An agent that sends no bot token: central, the broker, and the storage Worker as wrangler bundles
 * them, with a fake Discord that answers each bot's current token, and a bot host that answers with
 * the request it got.
 */
const ORIGIN = 'https://staging.textile.test'
const HUMAN = '234567890123456789'
const STRANGER = '234567890123456780'
const FIRST = '345678901234567890'
const SECOND = '345678901234567891'
/** A bot of someone else's, which Textile hosts too. */
const OTHERS = '345678901234567892'
const VAULT_KEY = Buffer.alloc(32, 9)

const tokenOf = (botId: string, secret: string) =>
  `${Buffer.from(botId).toString('base64')}.G1x2y3.${secret}`
const ownedBy = (userId: string) => ({ owner: { id: userId } })
const teamWith = (role: string) => ({
  owner: { id: 'team' },
  team: {
    owner_user_id: STRANGER,
    members: [{ membership_state: 2, role, user: { id: HUMAN } }],
  },
})

/** Discord's side of each bot: the token it takes, and what its application says. */
const bots = new Map<string, { name: string; token: string; application: object }>()
const oauth = discordOAuth()
/** Every Discord call made as a bot: which one, and what it asked for. */
const discordCalls: Array<string> = []
/** How many calls Discord refused for their token. */
let refusals = 0
/** The bots Discord won't say who manages for now, telling each call to wait two seconds. */
const limited = new Set<string>()
/** Whether Discord fails every call made as a bot, whatever its token. */
let outage = false
/** Discord says who manages a bot only once this resolves. */
let crowd = Promise.withResolvers<void>()
crowd.resolve()

const network = async (request: Request): Promise<Response> => {
  const url = new URL(request.url)
  if (url.hostname === 'bot-host.test') {
    return Response.json(
      {
        path: url.pathname,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      },
      { status: 409 },
    )
  }
  const authorization = request.headers.get('authorization') ?? ''
  const named = [...bots].find(([id]) => authorization.startsWith(`Bot ${tokenOf(id, '')}`))
  if (named === undefined) return oauth.fetch(request.url, await plain(request))
  const [id, bot] = named
  if (outage) return Response.json({ message: 'Service Unavailable' }, { status: 503 })
  if (authorization !== `Bot ${bot.token}`) {
    refusals += 1
    return Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
  }
  const route = url.pathname.replace('/api/v10', '')
  discordCalls.push(`${bot.name} ${route}`)
  if (route === '/users/@me') return Response.json({ id, username: bot.name, bot: true })
  if (route === '/applications/@me' && limited.has(id)) {
    return Response.json(
      { message: 'The resource is being rate limited.', retry_after: 2, global: false },
      { status: 429, headers: { 'retry-after': '2', 'x-ratelimit-scope': 'shared' } },
    )
  }
  if (route === '/applications/@me') {
    await crowd.promise
    return Response.json({ id, flags: 0, bot: { id, username: bot.name }, ...bot.application })
  }
  return Response.json({ message: 'Unknown', code: 10003 }, { status: 404 })
}

/**
 * A Worker that asks who manages the bot its path names, 50 times at once, and fetches once all 50
 * have reached the bot's object: calls on one stub arrive in order, so the last one's answer says so.
 */
const CROWD = `export default {
  async fetch(request, { BOT }) {
    const botId = new URL(request.url).pathname.slice(1)
    const bot = BOT.get(BOT.idFromName(botId))
    const reads = Array.from({ length: 50 }, () => bot.readApplication(botId))
    await bot.denials(botId, 'none')
    await fetch('https://crowd.test/')
    return Response.json(await Promise.all(reads))
  },
}`

let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let accessToken: string

const central = {
  fetch: async (request: Request) => {
    const response = await mf.dispatchFetch(request.url, {
      ...(await plain(request)),
      redirect: 'manual',
    })
    return new Response(response.body, response)
  },
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  central.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  )

/** One MCP message's result, whether it came as JSON or as an event stream. */
const send = async (method: string, params: object = {}, headers?: Record<string, string>) => {
  const text = await (await post({ jsonrpc: '2.0', id: 1, method, params }, headers)).text()
  return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result
}

/** Who the agent is to Discord, or what it's told instead. */
const whoAmI = async (args: object = {}, headers?: Record<string, string>): Promise<string> => {
  const result = await send(
    'tools/call',
    { name: 'discord_api_read', arguments: { operationId: 'get_my_user', ...args } },
    headers,
  )
  return result.isError ? result.content[0].text : result.structuredContent.data.username
}

const storeToken = (botId: string, token: string) =>
  createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(botId, token)

/** The confirm page as the person's agent signs in, and how they answer it. */
const consent = async () => {
  const started = await beginLogin(central, ORIGIN)
  const html = await (await returnFromDiscord(central, started)).response.text()
  const answer = (
    page: string,
    decision: 'allow' | 'add',
    fields: Parameters<typeof answerConsent>[5],
  ) => answerConsent(central, started, grantOf(page), decision, undefined, fields)
  /** Sign in as the agent that got the code in `answered`. */
  const finish = async (answered: Response) => {
    const code = new URL(answered.headers.get('location') ?? '').searchParams.get('code') ?? ''
    const params = {
      grant_type: 'authorization_code',
      code,
      code_verifier: started.verifier,
      client_id: started.clientId,
      redirect_uri: started.redirect,
      resource: `${ORIGIN}/mcp`,
    }
    const redeemed = await redeem(central, params, ORIGIN)
    expect(redeemed.status).toBe(200)
    accessToken = ((await redeemed.json()) as { access_token: string }).access_token
  }
  return { html, answer, finish }
}

/** What the dashboard's API answers a request signed in with `token`. */
const dashboard = (token: string, path: string, init: RequestInit = {}) =>
  central.fetch(
    new Request(`${ORIGIN}/api/dashboard/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }),
  )

/** The bots a confirm page offers. */
const offeredIn = (html: string) =>
  [...html.matchAll(/name="bot" value="(\d+)"/g)].map(([, id]) => id)

/** Sign the person's agent in, letting it act as `botIds`. */
const connect = async (botIds: ReadonlyArray<string>) => {
  const { html, answer, finish } = await consent()
  await finish(await answer(html, 'allow', { bots: botIds }))
}

beforeAll(async () => {
  const [auth, broker] = await Promise.all([
    bundle('auth'),
    bundle('broker'),
    (async () => {
      server = await storageServer()
    })(),
  ])
  storage = await server.connect()
  const storageBinding = {
    external: { address: new URL(server.connection.url).host, http: {} },
  }
  const unused = {
    compatibilityDate: auth.compatibilityDate,
    modules: true,
    script: 'export default { fetch: () => new Response(null, { status: 500 }) }',
  }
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
            DISCORD_OAUTH_ALLOWED_USER_IDS: HUMAN,
            DISCORD_COMMUNITY_GUILD_ID: community.guildId,
            DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
            DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
            BOT_HOSTS: { 'http://bot-host-0:3000': 'https://bot-host.test' },
            BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
            STORAGE_SECRET: server.connection.secret,
            TOOLS_ON_WORKER: 'all',
            BUNDLER_SECRET: 'bundler-secret',
            DISPATCH_SECRET: 'dispatch-secret',
          },
          serviceBindings: { STORAGE: storageBinding, BUNDLER: 'unused', DISPATCH: 'unused' },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: network,
        },
        {
          name: 'broker',
          ...broker,
          bindings: {
            STORAGE_SECRET: server.connection.secret,
            BOT_TOKEN_KEY: deriveVaultKeys(VAULT_KEY).token.toString('base64'),
            WORKFLOW_SECRET_KEY: deriveVaultKeys(VAULT_KEY).secret.toString('base64'),
            PLATFORM_ZONE: 'textile.test',
          },
          serviceBindings: { STORAGE: storageBinding },
          durableObjects: { BOT: 'Bot' },
          outboundService: network,
        },
        { ...unused, name: 'unused' },
        {
          ...unused,
          name: 'crowd',
          script: CROWD,
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: () => {
            crowd.resolve()
            return new Response(null, { status: 204 })
          },
        },
      ],
    }),
  )
  await mf.ready
  oauth.state.scope = 'identify guilds.join'
  oauth.state.userId = HUMAN
}, 120_000)

beforeEach(async () => {
  for (const [id, name, owner] of [
    [FIRST, 'First', HUMAN],
    [SECOND, 'Second', HUMAN],
    [OTHERS, 'Others', STRANGER],
  ] as const) {
    const token = tokenOf(id, 'stored')
    bots.set(id, { name, token, application: ownedBy(owner) })
    await storeToken(id, token)
  }
  await storage.takeBotRequests()
  // Whoever managed each bot in the test before is forgotten, so it's read from Discord again.
  await server.sql('DELETE FROM bot_team_checks')
})

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

describe('choosing an agent’s bots as it connects', () => {
  /** A bot Textile has never held a token of. */
  const NEW = '345678901234567893'
  const bringing = (application: object) => {
    const token = tokenOf(NEW, 'new')
    bots.set(NEW, { name: 'New', token, application })
    return token
  }

  it('offers the bots Discord says they manage, and holds the agent to the first answer', async () => {
    bots.set(SECOND, {
      name: 'Second',
      token: tokenOf(SECOND, 'stored'),
      application: teamWith('developer'),
    })
    const { html, answer, finish } = await consent()
    expect(offeredIn(html)).toEqual([FIRST, SECOND])
    const first = await answer(html, 'allow', { bots: [FIRST] })
    // Going back and ticking more gives the same agent nothing more.
    expect((await answer(html, 'allow', { bots: [FIRST, SECOND] })).status).toBe(302)
    await finish(first)
    expect(await whoAmI()).toBe('First')
    expect(await whoAmI({ bot_id: SECOND })).toContain('This client may not act as that bot.')
    // The dashboard shows what it may act as before it has.
    expect((await storage.clientGrants(HUMAN))[0]?.bots).toEqual([FIRST])
  })

  it('leaves out a bot whose team only lets them look, though they called with its token', async () => {
    await connect([])
    await whoAmI({}, { 'x-discord-bot-token': tokenOf(OTHERS, 'stored') })
    bots.set(SECOND, {
      name: 'Second',
      token: tokenOf(SECOND, 'stored'),
      application: teamWith('read_only'),
    })
    await server.sql('DELETE FROM bot_team_checks')
    expect(offeredIn((await consent()).html)).toEqual([FIRST])
  })

  it('lists their bots, here and on the dashboard, while Discord won’t answer about a stranger’s', async () => {
    const site = await siteLogin(central, ORIGIN)
    limited.add(OTHERS)
    try {
      // Reading the stranger's bot takes 15 seconds to give up, and a page that waits for it as long.
      const [{ html }, listed] = await Promise.all([consent(), dashboard(site, 'bots')])
      expect(offeredIn(html)).toEqual([FIRST, SECOND])
      const { bots: shown } = (await listed.json()) as { bots: Array<{ id: string }> }
      // The stranger's may be there too, for whoever called with its token.
      expect(shown.map(({ id }) => id)).toEqual(expect.arrayContaining([FIRST, SECOND]))
    } finally {
      limited.clear()
    }
  }, 10_000)

  it('adds a bot its owner pastes the token of, for the agent to act as once it is stored', async () => {
    const token = bringing(ownedBy(HUMAN))
    const { html, answer, finish } = await consent()
    const added = await (await answer(html, 'add', { token })).text()
    expect(offeredIn(added)).toEqual([FIRST, SECOND, NEW])
    expect(added).toContain('<bdi>New</bdi>')
    await finish(await answer(added, 'allow', { bots: [NEW] }))
    expect(await whoAmI()).toContain("it's ready in a few seconds")
    // A bot host takes the token from storage and stores it.
    const [request] = await storage.takeBotRequests()
    expect(request?.botId).toBe(NEW)
    await storeToken(NEW, token)
    expect(await whoAmI()).toBe('New')
  })

  it('stores no token from someone Discord doesn’t name as managing its bot', async () => {
    for (const application of [ownedBy(STRANGER), teamWith('read_only')]) {
      const token = bringing(application)
      const { html, answer } = await consent()
      const refused = await (await answer(html, 'add', { token })).text()
      expect(refused).toContain('You&#39;re signed in as @test-person.')
      expect(refused).not.toContain(token)
      expect(offeredIn(refused)).toEqual([FIRST, SECOND])
      expect(await storage.takeBotRequests()).toEqual([])
    }
  })

  it('tells them to reset a token only once Discord refused it, not while Discord is down', async () => {
    const token = bringing(ownedBy(HUMAN))
    const { html, answer } = await consent()
    outage = true
    try {
      const unasked = await (await answer(html, 'add', { token })).text()
      expect(unasked).toContain('be asked about that token. Try again in a minute.')
      expect(unasked).not.toContain('Reset it')
    } finally {
      outage = false
    }
    const refused = await (await answer(html, 'add', { token: tokenOf(NEW, 'old') })).text()
    expect(refused).toContain('Discord refused that token. Reset it')
  })
})

describe('bringing a bot’s token to the dashboard', () => {
  /** A bot Textile has never held a token of. */
  const BROUGHT = '345678901234567894'
  const TEAM = { owner: { id: 'team' } }
  const member = (membership_state: number, role: string) => ({
    ...TEAM,
    team: {
      owner_user_id: STRANGER,
      members: [{ membership_state, role, user: { id: HUMAN } }],
    },
  })
  const SIGN_IN = "You're signed in as @test-person."
  const ONLY_MANAGERS = `Only Brought's owner and team members in the Discord Developer Portal can add it or change its token. ${SIGN_IN} Ask the owner for a team invite and accept it, or sign in with the account that manages the bot.`
  const READ_ONLY = `Your role on Brought's team in the Discord Developer Portal is Read-only, so you can't add it or change its token. ${SIGN_IN} Ask the owner for another role, or sign in with the account that manages the bot.`

  let site: string
  const bring = async (token: string, bot?: string) => {
    const answer = await dashboard(site, 'tokens', {
      method: 'POST',
      body: JSON.stringify({ token, bot }),
    })
    return { status: answer.status, body: await answer.json() }
  }
  const listed = async () => {
    const { bots: shown } = (await (await dashboard(site, 'bots')).json()) as {
      bots: Array<{ id: string; role: string }>
    }
    return shown.map(({ id, role }) => `${id} ${role}`)
  }

  beforeAll(async () => {
    site = await siteLogin(central, ORIGIN)
  })

  it.each([
    ['its owner', BROUGHT, ownedBy(HUMAN)],
    ['an accepted team member', '345678901234567895', member(2, 'developer')],
  ])('adds the bot for %s', async (_, botId, application) => {
    const token = tokenOf(botId, 'new')
    bots.set(botId, { name: 'Brought', token, application })
    expect(await bring(token)).toEqual({ status: 200, body: { botId } })
    expect((await storage.takeBotRequests()).map((request) => request.botId)).toEqual([botId])
    await storeToken(botId, token)
    expect(await listed()).toContain(`${botId} manage`)
  })

  it.each([
    ['a stranger', ownedBy(STRANGER), ONLY_MANAGERS],
    ['someone invited to the team who hasn’t accepted', member(1, 'admin'), ONLY_MANAGERS],
    ['a Read-only team member', member(2, 'read_only'), READ_ONLY],
  ])('stores, links, and brings online nothing for %s', async (_, application, error) => {
    const botId = '345678901234567896'
    const token = tokenOf(botId, 'new')
    bots.set(botId, { name: 'Brought', token, application })
    expect(await bring(token)).toEqual({ status: 422, body: { error } })
    expect(await storage.takeBotRequests()).toEqual([])
    // Even once the bot is hosted, as when its owner adds it with the same token, they have no link to it.
    await storeToken(botId, token)
    expect(await listed()).not.toContain(`${botId} manage`)
  })

  it('says to try again, not that the bot isn’t theirs, while Discord can’t say who manages it', async () => {
    const token = tokenOf(BROUGHT, 'new')
    bots.set(BROUGHT, { name: 'Brought', token, application: ownedBy(STRANGER) })
    outage = true
    try {
      expect(await bring(token)).toEqual({
        status: 422,
        body: { error: "Discord couldn't be asked about that token. Try again in a minute." },
      })
    } finally {
      outage = false
    }
    expect(await storage.takeBotRequests()).toEqual([])
  })

  it('gives a manager whose access lapsed with a reset token the bot back', async () => {
    const reset = tokenOf(SECOND, 'reset')
    bots.set(SECOND, { name: 'Second', token: reset, application: member(2, 'admin') })
    // Discord refuses the stored token, so it can't say who manages the bot.
    expect(await listed()).not.toContain(`${SECOND} manage`)
    expect(await bring(reset, SECOND)).toEqual({ status: 200, body: { botId: SECOND } })
    expect(await listed()).toContain(`${SECOND} manage`)
  })
})

describe('an agent that sends no bot token', () => {
  it('acts as its one bot without naming it, and brings it online', async () => {
    await connect([FIRST])
    const { instructions } = await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'agent', version: '1' },
    })
    expect(instructions).toContain(`Every call acts as the bot First (${FIRST}).`)
    const { tools } = await send('tools/list')
    expect(JSON.stringify(tools)).not.toContain('"bot_id":')

    expect(await whoAmI()).toBe('First')
    await expect
      .poll(() => storage.takeBotRequests())
      .toEqual([{ botId: FIRST, handoff: null, byAgent: true }])
    expect((await storage.clientGrants(HUMAN))[0]?.bots).toEqual([FIRST])
  })

  it('can’t use its login on the dashboard, which would let it change bots it may not act as', async () => {
    await connect([])
    const secret = { method: 'POST', body: JSON.stringify({ name: 'KEY', value: 'x' }) }
    for (const refused of [
      await dashboard(accessToken, 'bots'),
      await dashboard(accessToken, `bots/${FIRST}/secrets/set`, secret),
      await dashboard(accessToken, 'agents'),
    ]) {
      expect(refused.status).toBe(403)
      expect(await refused.json()).toEqual({ error: 'site_only' })
    }
    expect(await storage.listSecrets(FIRST)).toEqual([])
    const site = await siteLogin(central, ORIGIN)
    expect((await dashboard(site, `bots/${FIRST}/secrets/set`, secret)).status).toBe(200)
  })

  it('shares one read of who manages the bot with everyone asking at that moment, and no later', async () => {
    const worker = await mf.getWorker('crowd')
    const reads = () => discordCalls.filter((call) => call === 'First /applications/@me').length
    const askAtOnce = async () => {
      const before = reads()
      crowd = Promise.withResolvers()
      const answers = (await (await worker.fetch(`http://crowd/${FIRST}`)).json()) as Array<{
        ok: boolean
      }>
      return { answered: answers.filter(({ ok }) => ok).length, reads: reads() - before }
    }
    expect(await askAtOnce()).toEqual({ answered: 50, reads: 1 })
    expect(await askAtOnce()).toEqual({ answered: 50, reads: 1 })
  })

  it('is told the bot can’t be reached once Discord has kept it waiting for 15 seconds', async () => {
    await connect([SECOND])
    limited.add(SECOND)
    try {
      expect(await whoAmI()).toContain("This bot can't be reached right now.")
      // The read itself ended, so Discord isn't asked again after the wait it was in.
      const asked = discordCalls.length
      await new Promise((resolve) => setTimeout(resolve, 3_000))
      expect(discordCalls.length).toBe(asked)
    } finally {
      limited.clear()
    }
    expect(await whoAmI()).toBe('Second')
  }, 30_000)

  it('names one of several bots in each call, and is told which it may act as', async () => {
    await connect([FIRST, SECOND])
    const { tools } = await send('tools/list')
    expect(tools.length).toBeGreaterThan(20)
    for (const { inputSchema } of tools) {
      expect(inputSchema.properties.bot_id.enum).toEqual([FIRST, SECOND])
      expect(inputSchema.required).toContain('bot_id')
    }

    expect(await whoAmI({ bot_id: SECOND })).toBe('Second')
    expect(await whoAmI({ bot_id: FIRST })).toBe('First')
    const choices = `First (${FIRST}), Second (${SECOND})`
    expect(await whoAmI()).toContain(
      `Name the bot to act as in bot_id, by application ID: ${choices}`,
    )
    const before = discordCalls.length
    expect(await whoAmI({ bot_id: OTHERS })).toContain(
      `This client may not act as that bot. It may act as ${choices}.`,
    )
    expect(discordCalls.slice(before).filter((call) => call.startsWith('Others'))).toEqual([])
  })

  it('is refused every bot until its person chose some, but still sends a token as before', async () => {
    await connect([])
    expect(await whoAmI()).toContain('This client may not act as any bot.')
    expect(await whoAmI({ bot_id: FIRST })).toContain('This client may not act as any bot.')
    const token = tokenOf(FIRST, 'stored')
    expect(await whoAmI({}, { 'x-discord-bot-token': token })).toBe('First')
    // Having called with the token gives the grant nothing.
    expect(await whoAmI()).toContain('This client may not act as any bot.')
  })

  it('loses the bot on the next call once its person no longer manages it', async () => {
    await connect([FIRST])
    const token = tokenOf(FIRST, 'stored')
    // They also held its token once, which isn't managing it.
    expect(await whoAmI({}, { 'x-discord-bot-token': token })).toBe('First')
    for (const [application, told] of [
      [teamWith('admin'), 'First'],
      [teamWith('read_only'), 'its Discord team gives you the Read-only role'],
      [ownedBy(STRANGER), "Discord doesn't name you as this bot's owner or on its team"],
    ] as const) {
      bots.set(FIRST, { name: 'First', token, application })
      expect(await whoAmI()).toContain(told)
    }
  })

  it('acts with a replaced token on its next call, and is told when the stored one is refused', async () => {
    // A bot of its own, since Discord never takes a token again that it refused.
    const RESET = '345678901234567894'
    const takes = (token: string) =>
      bots.set(RESET, { name: 'Reset', token, application: ownedBy(HUMAN) })
    takes(tokenOf(RESET, 'before'))
    await storeToken(RESET, tokenOf(RESET, 'before'))
    await connect([RESET])
    expect(await whoAmI()).toBe('Reset')
    const token = tokenOf(RESET, 'after')
    takes(token)
    const before = refusals
    for (let call = 0; call < 6; call += 1) {
      expect(await whoAmI()).toContain("Discord refuses this bot's token.")
    }
    // Once for the call that finds out, once more to be sure, and then Discord isn't asked again.
    expect(refusals - before).toBe(2)
    await storeToken(RESET, token)
    expect(await whoAmI()).toBe('Reset')
  })

  it('leaves its bot’s workflows calling Discord with a replaced token from their first call', async () => {
    const objects = await mf.getDurableObjectNamespace('BOT', 'broker')
    const bot = objects.get(objects.idFromName(FIRST)) as unknown as {
      serve(request: Request, run: Record<string, unknown>): Promise<Response>
    }
    const callAsWorkflow = async () => {
      const answer = await bot.serve(new Request('https://discord.com/api/v10/users/@me'), {
        runId: 'run-1',
        botId: FIRST,
        workflowId: 'workflow-1',
        grants: { operations: ['get_my_user'], families: [], hosts: [] },
        secrets: [],
      })
      return { status: answer.status, body: await answer.json() }
    }
    const called = { status: 200, body: { id: FIRST, username: 'First', bot: true } }
    expect(await callAsWorkflow()).toEqual(called)
    const token = tokenOf(FIRST, 'reset')
    bots.set(FIRST, { name: 'First', token, application: ownedBy(HUMAN) })
    await storeToken(FIRST, token)
    expect(await callAsWorkflow()).toEqual(called)
  })

  it('runs no call from a batch, which could name several bots', async () => {
    await connect([FIRST])
    const listed = () => discordCalls.filter((call) => call === 'First /users/@me/guilds').length
    const params = { name: 'discord_api_read', arguments: { operationId: 'list_my_guilds' } }
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params }
    await post(call)
    const before = listed()
    expect(before).toBeGreaterThan(0)
    await post([call], { 'mcp-protocol-version': '2025-03-26' })
    expect(listed()).toBe(before)
  })

  it('reaches the bot host as the checked bot, never as one it names in a header', async () => {
    await connect([FIRST, SECOND])
    const forged = { 'x-discord-mcp-bot': OTHERS, 'x-discord-mcp-actor': STRANGER }
    const join = { guildId: FIRST, channelId: FIRST }
    const forwarded = await post(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'discord_voice_join', arguments: { ...join, bot_id: SECOND } },
      },
      forged,
    )
    const { headers, body } = (await forwarded.json()) as {
      headers: Record<string, string>
      body: string
    }
    expect(headers['x-discord-mcp-bot']).toBe(SECOND)
    expect(headers['x-discord-mcp-actor']).toBe(HUMAN)
    expect(headers).not.toHaveProperty('x-discord-bot-token')
    expect(JSON.parse(body).params.arguments).toEqual(join)

    // With a token, the header still goes nowhere.
    const withToken = await mf.dispatchFetch(`${ORIGIN}/voice?guild_id=${FIRST}`, {
      headers: {
        ...forged,
        upgrade: 'websocket',
        authorization: `Bearer ${accessToken}`,
        'x-discord-bot-token': tokenOf(FIRST, 'stored'),
      },
    })
    const seen = (await withToken.json()) as { headers: Record<string, string> }
    expect(seen.headers).not.toHaveProperty('x-discord-mcp-bot')
  })

  it('opens voice and agent sockets as the bot its query names, checked the same way', async () => {
    await connect([FIRST, SECOND])
    const open = async (path: string) => {
      const response = await mf.dispatchFetch(`${ORIGIN}${path}`, {
        headers: { upgrade: 'websocket', authorization: `Bearer ${accessToken}` },
      })
      response.webSocket?.accept()
      response.webSocket?.close()
      const { error, headers } = (response.status === 101 ? {} : await response.json()) as {
        error?: string
        headers?: Record<string, string>
      }
      return [response.status, error ?? headers?.['x-discord-mcp-bot']]
    }
    expect(await open(`/voice?guild_id=${FIRST}&bot_id=${SECOND}`)).toEqual([409, SECOND])
    expect(await open(`/agents/helper?bot_id=${SECOND}`)).toEqual([101, undefined])
    for (const path of [`/voice?guild_id=${FIRST}`, '/agents/helper?']) {
      expect(await open(path)).toEqual([400, 'bot_required'])
      expect(await open(`${path}&bot_id=${OTHERS}`)).toEqual([403, 'bot_not_granted'])
    }
    bots.set(SECOND, {
      name: 'Second',
      token: tokenOf(SECOND, 'stored'),
      application: teamWith('read_only'),
    })
    expect(await open(`/voice?guild_id=${FIRST}&bot_id=${SECOND}`)).toEqual([
      403,
      'not_bot_manager',
    ])
    expect(await open(`/agents/helper?bot_id=${SECOND}`)).toEqual([403, 'not_bot_manager'])
  })

  it('stops hearing from the bot once its person no longer manages it', async () => {
    await connect([FIRST])
    const { webSocket } = await mf.dispatchFetch(`${ORIGIN}/agents/helper`, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${accessToken}` },
    })
    if (webSocket === null) throw new Error('No WebSocket')
    const heard: Array<Record<string, unknown>> = []
    webSocket.addEventListener('message', ({ data }) => heard.push(JSON.parse(String(data))))
    webSocket.accept()
    bots.set(FIRST, {
      name: 'First',
      token: tokenOf(FIRST, 'stored'),
      application: ownedBy(STRANGER),
    })
    const objects = await mf.getDurableObjectNamespace('BOT', 'broker')
    const bot = objects.get(objects.idFromName(FIRST)) as unknown as {
      serve(request: Request, run: Record<string, unknown>): Promise<Response>
    }
    const delivered = await bot.serve(
      new Request('https://agents.textile.internal/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'helper', event: {} }),
      }),
      {
        runId: 'run-1',
        botId: FIRST,
        workflowId: 'workflow-1',
        grants: { operations: [], families: [], hosts: [], agents: ['helper'] },
        secrets: [],
      },
    )
    expect(await delivered.json()).toEqual({ delivery: 'offline' })
    await expect.poll(() => heard).toEqual([{ ready: { userId: HUMAN } }, { ended: 'signedOut' }])
  })
})
