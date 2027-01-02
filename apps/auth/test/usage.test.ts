import { readdir, readFile } from 'node:fs/promises'
import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  community,
  discordOAuth,
  loginConfig,
  siteLogin,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain, signInsPerCaller } from './workerd.ts'

/**
 * How much Textile is used: who may see it, and its recording on the hour, on the auth Worker as it
 * deploys and the storage Worker beside it, in workerd. Only Discord is faked.
 */
const ORIGIN = 'https://textile.test'
const OWNER = '234567890123456781'
const ADMIN = '234567890123456782'
const LISTED = '234567890123456783'
const BOT_ID = '345678901234567890'
const DAY_MS = 24 * 60 * 60 * 1000
const MIDNIGHT = Math.floor(Date.now() / DAY_MS) * DAY_MS
const YESTERDAY = new Date(MIDNIGHT - DAY_MS).toISOString().slice(0, 10)

const member = (id: string) => ({ membership_state: 2, role: 'admin', user: { id } })
const PERSONAL = { id: 'app', owner: { id: OWNER }, team: null }
/** A team's application, whose `owner` is then the team's own user. */
const TEAMS = {
  id: 'app',
  owner: { id: LISTED },
  team: { owner_user_id: OWNER, members: [OWNER, ADMIN].map(member) },
}

const oauth = discordOAuth()
/** What Discord answers the community bot about its application. */
let application: () => Response
let asked = 0
/** The storage methods that fail. */
const failing = new Set<string>()

let bundled: Awaited<ReturnType<typeof bundle>>
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let mf: Miniflare

/** Deploys the Worker, with the community bot's token unless `token` is false. */
const deploy = async ({ token = true } = {}) => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      ...bundled,
      ratelimits: signInsPerCaller(10_000),
      d1Databases: ['WAITLIST'],
      bindings: {
        PUBLIC_BASE_URL: ORIGIN,
        DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
        DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
        OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
        DISCORD_OAUTH_ALLOWED_USER_IDS: [OWNER, ADMIN, LISTED].join(','),
        ...(token && {
          DISCORD_COMMUNITY_GUILD_ID: community.guildId,
          DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
          DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
        }),
        BOT_HOSTS: { 'http://textile-bot-host-0.textile-bot-host:3000': 'https://bot-host.test' },
        BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
        STORAGE_SECRET: server.connection.secret,
      },
      serviceBindings: {
        STORAGE: async (request: Request) => {
          const { pathname } = new URL(request.url)
          const sent = await plain(request)
          const { method } = JSON.parse(sent.body || '{}') as { method?: string }
          if (failing.has(method ?? '')) return new Response('down', { status: 500 })
          return fetch(new URL(pathname, server.connection.url), sent)
        },
      },
      outboundService: async (request: Request) => {
        if (
          new URL(request.url).pathname !== '/api/v10/applications/@me' ||
          request.headers.get('authorization') !== `Bot ${Redacted.value(community.botToken)}`
        )
          return oauth.fetch(request.url, await plain(request))
        asked += 1
        return application()
      },
    }),
  )
  const waitlist = await mf.getD1Database('WAITLIST')
  const migrations = new URL('../migrations/', import.meta.url)
  for (const file of (await readdir(migrations)).sort())
    await waitlist.prepare(await readFile(new URL(file, migrations), 'utf8')).run()
}

const central = {
  fetch: async (request: Request) => {
    const response = await mf.dispatchFetch(request.url, {
      ...(await plain(request)),
      redirect: 'manual',
    })
    return new Response(response.body, response)
  },
}
/** `path` of the dashboard's API, as `userId` signed in on the site. */
const ask = async (userId: string, path = 'usage', method = 'GET') => {
  oauth.state.userId = userId
  const token = await siteLogin(central, ORIGIN)
  return central.fetch(
    new Request(`${ORIGIN}/api/dashboard/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    }),
  )
}
/** What a path that never was answers. */
const missing = async (userId: string) => {
  const response = await ask(userId, 'nothing-here')
  return { status: response.status, body: await response.text() }
}
const tick = async (minutes: number) =>
  (await mf.getWorker()).scheduled({
    scheduledTime: new Date(MIDNIGHT + minutes * 60_000),
    cron: '* * * * *',
  })

beforeAll(async () => {
  ;[bundled, server] = await Promise.all([bundle('auth'), storageServer()])
  storage = await server.connect()
}, 120_000)
afterAll(() => server?.close())
beforeEach(async () => {
  application = () => Response.json(PERSONAL)
  asked = 0
  failing.clear()
  await server.sql('DELETE FROM usage_days')
})
afterEach(() => mf?.dispose())

describe('the usage totals', () => {
  it.each([
    ['a person owns', PERSONAL],
    ['a team owns', TEAMS],
  ])('open to the owner alone of an application %s, naming nobody', async (_, owned) => {
    application = () => Response.json(owned)
    await deploy()
    await storage.setAllowedUsers([OWNER, ADMIN, LISTED])
    await storage.storeSealedToken(BOT_ID, 'sealed', 'mark')
    await storage.recordUsage(new Date(MIDNIGHT), 5)

    const response = await ask(OWNER)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({
      now: expect.objectContaining({ peopleWithAccess: 3, bots: 1, waitlistEntries: 1 }),
      days: [{ day: YESTERDAY, totals: expect.objectContaining({ bots: 1, waitlistEntries: 5 }) }],
    })
    for (const seeded of [OWNER, ADMIN, LISTED, BOT_ID]) expect(text).not.toContain(seeded)

    for (const person of [ADMIN, LISTED]) {
      const refused = await ask(person)
      expect({ status: refused.status, body: await refused.text() }).toEqual(await missing(person))
      expect(refused.status).toBe(404)
    }
    expect((await ask(OWNER, 'usage', 'POST')).status).toBe(404)
    expect((await ask(OWNER, 'usage/days')).status).toBe(404)
    // Discord's word is kept for a while.
    expect(asked).toBe(1)
  })

  it('are missing where Textile has no application’s token to ask with', async () => {
    await deploy({ token: false })
    const refused = await ask(OWNER)
    expect({ status: refused.status, body: await refused.text() }).toEqual(await missing(OWNER))
    expect(asked).toBe(0)
  })

  it('stay shut while Discord can’t say who the owner is', async () => {
    await deploy()
    for (const answer of [
      () => Response.json({ message: '500' }, { status: 500 }),
      () => new Response('<html>'),
      () => Response.json({ id: 'app' }),
      () => Response.json({ ...TEAMS, team: { members: [member(OWNER)] } }),
    ]) {
      application = answer
      const response = await ask(OWNER)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'discord_unavailable' })
    }
    application = () => Response.json(PERSONAL)
    expect((await ask(OWNER)).status).toBe(200)
  })
})

describe('each minute', () => {
  const days = () => storage.usageDays(9)

  it('records yesterday on the hour, or the next hour when that failed', async () => {
    await deploy()
    await tick(1)
    expect(await days()).toEqual([])
    failing.add('recordUsage')
    await storage.setAllowedUsers([])
    await tick(0)
    expect(await days()).toEqual([])
    // The allowlist got through all the same.
    expect(await storage.isAllowedUser(OWNER)).toBe(true)
    failing.clear()
    await tick(60)
    expect(await days()).toEqual([
      { day: YESTERDAY, totals: expect.objectContaining({ waitlistEntries: 0 }) },
    ])
  })

  it('records even when the allowlist did not reach storage', async () => {
    await deploy()
    failing.add('setAllowedUsers')
    await tick(0)
    expect(await days()).toHaveLength(1)
  })
})
