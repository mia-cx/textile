import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  beginLogin,
  community,
  discordOAuth,
  finishLogin,
  login,
  loginConfig,
  redeem,
  siteLogin,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain, signInsPerCaller } from './workerd.ts'

/**
 * Joining by invite, on the auth Worker as it deploys and the storage Worker beside it, in workerd.
 * Only Discord is faked, and the site, whose part `join` plays.
 */
const ORIGIN = 'https://staging.textile.test'
const LISTED = '234567890123456789'
const [ANA, BO] = ['345678901234567890', '345678901234567891'] as const
const SIGN_IN_LIMIT = 20

const oauth = discordOAuth()
oauth.state.scope = 'identify guilds.join'
let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
/** Whether the Worker's storage binding fails. */
let storageDown = false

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

beforeAll(async () => {
  const [bundled] = await Promise.all([
    bundle('auth'),
    (async () => {
      server = await storageServer()
    })(),
  ])
  storage = await server.connect()
  mf = new Miniflare(
    convertV4MiniflareOptions({
      ...bundled,
      ratelimits: signInsPerCaller(SIGN_IN_LIMIT),
      bindings: {
        PUBLIC_BASE_URL: ORIGIN,
        DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
        DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
        OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
        DISCORD_OAUTH_ALLOWED_USER_IDS: LISTED,
        DISCORD_COMMUNITY_GUILD_ID: community.guildId,
        DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
        DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
        BOT_HOSTS: { 'http://textile-bot-host-0.textile-bot-host:3000': 'https://bot-host.test' },
        BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
        STORAGE_SECRET: server.connection.secret,
      },
      serviceBindings: {
        STORAGE: async (request: Request) => {
          if (storageDown) return new Response('down', { status: 500 })
          const { pathname } = new URL(request.url)
          return fetch(new URL(pathname, server.connection.url), await plain(request))
        },
      },
      outboundService: async (request: Request) =>
        new URL(request.url).hostname === 'bot-host.test'
          ? Response.json({ from: 'the bot host' })
          : oauth.fetch(request.url, await plain(request)),
    }),
  )
  await mf.ready
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

beforeEach(async () => {
  storageDown = false
  await server.sql('DELETE FROM invited_people')
  await server.sql('DELETE FROM invite_links')
  await storage.setAllowedUsers([LISTED])
})

const SITE = `${ORIGIN}/auth/callback`
/** `userId` signing in on the site, having opened an invite link, up to the code Discord brings back. */
const arrive = async (userId: string) => {
  oauth.state.userId = userId
  const started = await beginLogin(central, ORIGIN, SITE, 'Textile', true)
  return finishLogin(central, started)
}
/** The site redeeming `arrived`'s code with the invite its own cookie kept. */
const join = (arrived: Awaited<ReturnType<typeof arrive>>, invite: string) =>
  redeem(central, { ...arrived.params, invite }, ORIGIN)
const newLink = async (limit = 10) =>
  (await storage.makeInviteLink({ name: 'post', limit, endsAt: null })) ?? ''
const joined = async () => (await storage.inviteLinks())[0]?.joined
const tokenIn = async (response: Response) => {
  expect(response.status).toBe(200)
  return ((await response.json()) as { access_token: string }).access_token
}
const dashboard = (token: string, path: string, method = 'GET') =>
  central.fetch(
    new Request(`${ORIGIN}/api/dashboard/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    }),
  )
const stateOf = async (code: string, headers: Record<string, string> = {}) =>
  central.fetch(
    new Request(`${ORIGIN}/invite`, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ code }),
    }),
  )

describe('joining by invite', () => {
  it('opens the dashboard to someone on no list, who can then connect an agent', async () => {
    const token = await tokenIn(await join(await arrive(ANA), await newLink()))
    expect((await dashboard(token, 'bots')).status).toBe(200)
    // The agent's own sign-in, by a client of anyone's making, needs no invite anymore.
    const { tokens } = await login(central, ORIGIN)
    const call = () =>
      central.fetch(
        new Request(`${ORIGIN}/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokens.access_token}`,
            'x-discord-bot-token': `${Buffer.from('456789012345678901').toString('base64')}.G1x2y3.z`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      )
    const answered = await call()
    expect(answered.status).toBe(200)
    expect(await answered.json()).toEqual({ from: 'the bot host' })
    expect(await joined()).toBe(1)

    // The same login, of someone who never joined.
    await server.sql('DELETE FROM invited_people')
    const refused = await call()
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ error: 'access_denied' })
  })

  it('lets someone finish whose sign-in failed after it spent the last invite on them', async () => {
    const code = await newLink(1)
    const arrived = await arrive(ANA)
    oauth.state.status = 503
    expect((await join(arrived, code)).status).toBe(502)
    oauth.state.status = 200
    expect(await (await stateOf(code)).json()).toEqual({ state: 'used-up' })
    await tokenIn(await join(await arrive(ANA), code))
  })

  it('leaves someone without a link on the waitlist', async () => {
    oauth.state.userId = BO
    const { destination } = await finishLogin(central, await beginLogin(central, ORIGIN, SITE))
    expect(destination.searchParams.get('error')).toBe('access_denied')
    expect(destination.searchParams.get('waitlist')).toBe('joined')
  })

  it('spends nothing on someone who has access already', async () => {
    const code = await newLink()
    for (const person of [LISTED, ANA, ANA]) {
      await tokenIn(await join(await arrive(person), code))
    }
    expect(await joined()).toBe(1)
  })

  it('lets in exactly one of two people who use the last invite at once', async () => {
    const code = await newLink(1)
    const [ana, bo] = [await arrive(ANA), await arrive(BO)]
    const answers = await Promise.all([join(ana, code), join(bo, code)])
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 403])
  })

  // Anyone can make the address that starts a sign-in, so saying "invited" there opens nothing by itself.
  it('lets nobody in by the sign-in address alone, nor spends an invite named there', async () => {
    const code = await newLink()
    oauth.state.userId = ANA
    const started = await beginLogin(central, ORIGIN, SITE, 'Textile', true)
    const crafted = new URL(started.authorize)
    crafted.searchParams.set('invited', code)
    crafted.searchParams.set('invite', code)
    const discordUrl = new URL(
      (await central.fetch(new Request(crafted))).headers.get('location') ?? '',
    )
    expect(discordUrl.href).not.toContain(code)
    const { params } = await finishLogin(central, started)
    expect((await redeem(central, params, ORIGIN)).status).toBe(400)
    expect(await joined()).toBe(0)
    // Nor for a client that isn't the site: its person is turned away as ever.
    const other = await finishLogin(
      central,
      await beginLogin(central, ORIGIN, undefined, 'Another client', true),
    )
    expect(other.destination.searchParams.get('error')).toBe('access_denied')
  })

  it('spends nothing on a code brought without what this browser started the sign-in with', async () => {
    const code = await newLink()
    const arrived = await arrive(ANA)
    const params = { ...arrived.params, code_verifier: 'w'.repeat(43), invite: code }
    expect((await redeem(central, params, ORIGIN)).status).toBe(400)
    expect(await joined()).toBe(0)
  })
})

describe('someone removed', () => {
  it('is refused from the next request on, and by every other invite', async () => {
    const token = await tokenIn(await join(await arrive(ANA), await newLink()))
    const theirs = (await (await dashboard(token, 'invite')).json()) as { code: string }
    await storage.removePerson(ANA)

    const refused = await dashboard(token, 'bots')
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ error: 'access_denied' })
    const { code: another } = await storage.ownInvite(LISTED)
    expect((await join(await arrive(ANA), another)).status).toBe(403)
    expect(await (await stateOf(theirs.code)).json()).toEqual({ state: 'stopped' })
  })
})

describe('while storage is down', () => {
  it('lets in the people on the list, and asks everyone else to try again', async () => {
    const code = await newLink()
    const invited = await tokenIn(await join(await arrive(ANA), code))
    const arrived = await arrive(BO)
    storageDown = true

    oauth.state.userId = LISTED
    await siteLogin(central, ORIGIN)

    oauth.state.userId = ANA
    oauth.members.delete(ANA)
    const { destination } = await finishLogin(central, await beginLogin(central, ORIGIN, SITE))
    expect(destination.searchParams.get('error')).toBe('temporarily_unavailable')
    // They are on the waitlist all the same.
    expect(oauth.members.get(ANA)).toEqual(new Set([community.waitlistRoleId]))
    const asked = () =>
      Promise.all([dashboard(invited, 'bots'), join(arrived, code), stateOf(code)])
    for (const unsure of await asked()) {
      expect(unsure.status).toBe(503)
      expect(await unsure.json()).toEqual({ error: 'temporarily_unavailable' })
    }
    // Nothing was spent on the way: the same session, code, and link work once it's back.
    storageDown = false
    expect((await asked()).map(({ status }) => status)).toEqual([200, 200, 200])
  })
})

describe('opening an invite link', () => {
  it('says whether it works and nothing of whose it is, at a limited rate', async () => {
    const { code } = await storage.ownInvite(LISTED)
    const guesser = { 'cf-connecting-ip': '203.0.113.7' }
    const first = await stateOf(code, guesser)
    expect(await first.json()).toEqual({ state: 'open' })
    const guesses = await Promise.all(
      Array.from({ length: SIGN_IN_LIMIT }, (_, n) => stateOf(`guess-${n}`, guesser)),
    )
    expect(guesses.filter(({ status }) => status === 429)).toHaveLength(1)
    expect((await stateOf(code)).status).toBe(200)
  })
})

describe("a person's own link on the dashboard", () => {
  it('is theirs to read and replace', async () => {
    oauth.state.userId = LISTED
    const token = await siteLogin(central, ORIGIN)
    const own = async () =>
      (await (await dashboard(token, 'invite')).json()) as { code: string; left: number }
    const first = await own()
    expect(first).toEqual({ code: expect.any(String), left: 5, limit: 5 })
    // 128 random bits, in base64url.
    expect(first.code).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect((await dashboard(token, 'invite/replace', 'POST')).status).toBe(200)
    expect((await own()).code).not.toBe(first.code)
    expect(await (await stateOf(first.code)).json()).toEqual({ state: 'stopped' })
  })
})
