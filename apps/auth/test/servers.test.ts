import { createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import {
  type CaseMember,
  PUBLISHED_FEATURE,
  SETTINGS_CASES,
  SETTINGS_SERVER,
} from '@textile/isolate/testing'
import { type Storage, shardLease } from '@textile/storage'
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
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain } from './workerd.ts'

/**
 * The settings panels' API through the auth, broker, and storage Workers as wrangler bundles them,
 * in workerd. Discord is a fake: what it says about the server changes between requests, as a
 * member's roles do. So are the bot hosts' answers about which servers each bot is in, whose own
 * tests are in packages/bot-host/test/runtimes.test.ts.
 */
const ORIGIN = 'https://staging.textile.test'
const BOT = '345678901234567890'
const TOKEN = `${Buffer.from(BOT).toString('base64')}.G1x2y3.private-real`
const VAULT_KEY = Buffer.alloc(32, 9)
const WORKFLOW = 'welcome'
const SERVER = SETTINGS_SERVER.id
/** A server the person manages that the bot isn't in, and one they only belong to. */
const WITHOUT_BOT = '223456789012345679'
const NOT_MANAGED = '223456789012345680'
const PRIVATE_CHANNEL = '123456789012345680'
const VIEW_CHANNEL = String(1n << 10n)
const MANAGE_GUILD = String(1n << 5n)
const { moderator, owner } = SETTINGS_SERVER.members

const oauth = discordOAuth()
/** The roles of each member of the server, as Discord has them at this moment. */
let members: Map<string, ReadonlyArray<string>>
let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let workflowId: string
let stopWatching: (() => Promise<void>) | undefined

/** Discord's API, for the bot's own token, about the one server it is in. */
const asBot = (route: string) => {
  const member = /^\/guilds\/\d+\/members\/(\d+)$/.exec(route)?.[1]
  if (route === '/users/@me') return { id: BOT, username: 'Welcomer', avatar: null, bot: true }
  if (route === '/users/@me/guilds') return [{ id: SERVER }]
  if (route === `/guilds/${SERVER}`) {
    return {
      id: SERVER,
      name: 'Weavers',
      icon: null,
      owner_id: owner.id,
      roles: SETTINGS_SERVER.roles.map((role) =>
        role.name === 'everyone' ? { ...role, permissions: VIEW_CHANNEL } : role,
      ),
    }
  }
  if (route === `/guilds/${SERVER}/channels`) {
    return [
      { id: '123456789012345677', name: 'Lobby', type: 4, position: 0 },
      ...SETTINGS_SERVER.channelIds.map((id, position) => ({
        id,
        name: ['general', 'quiet'][position],
        type: 0,
        position,
        parent_id: '123456789012345677',
      })),
      {
        id: PRIVATE_CHANNEL,
        name: 'owners-only',
        type: 0,
        position: 9,
        permission_overwrites: [{ id: SERVER, type: 0, allow: '0', deny: VIEW_CHANNEL }],
      },
    ]
  }
  const roles = member === undefined ? undefined : members.get(member)
  return roles === undefined ? undefined : { user: { id: member }, roles }
}

/** Another bot with settings, which is in none of the person's servers. */
const OTHER_BOT = '345678901234567891'
const OTHER_TOKEN = `${Buffer.from(OTHER_BOT).toString('base64')}.G1x2y3.private-other`
/** The servers each bot's shard hears, as its host says; a bot missing here has no host to ask. */
let hosted: Map<string, ReadonlyArray<string>>
/** The routes Discord was asked as each bot. */
let asked: Array<{ readonly token: string | null; readonly route: string }>
/** Discord answers nothing about the bots' servers. */
let down = false

const discord = async (request: Request) => {
  const token = request.headers.get('authorization')
  const { pathname } = new URL(request.url)
  if (token?.startsWith('Bot ')) asked.push({ token, route: pathname })
  if (down && token === `Bot ${TOKEN}`) return new Response(null, { status: 500 })
  if (token !== `Bot ${TOKEN}`) {
    return oauth.fetch(request.url, await plain(request))
  }
  const answer = asBot(pathname.replace('/api/v10', ''))
  return answer === undefined
    ? Response.json({ message: 'Unknown', code: 10007 }, { status: 404 })
    : Response.json(answer)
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

/** The site signing `userId` in, by its own callback, as Discord grants `scope`. */
const signIn = async (userId: string, scope = 'identify guilds.join guilds') => {
  oauth.state.userId = userId
  oauth.state.scope = scope
  const { params } = await finishLogin(
    central,
    await beginLogin(central, ORIGIN, `${ORIGIN}/auth/callback`),
  )
  return ((await (await redeem(central, params, ORIGIN)).json()) as { access_token: string })
    .access_token
}

const api = async (token: string, path: string, body?: unknown) => {
  const response = await central.fetch(
    new Request(`${ORIGIN}/api/dashboard/${path}`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    }),
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

const FEATURE = `servers/${SERVER}/bots/${BOT}/${WORKFLOW}/${PUBLISHED_FEATURE.name}`
const set = (token: string, changes: Record<string, unknown>) =>
  api(token, `${FEATURE}/set`, { changes })
/** What the slash command and the feature read: the workflow's own KV. */
const stored = async () =>
  JSON.parse((await storage.loadWorkflowValue(workflowId, `settings:autorole:${SERVER}`)) ?? 'null')

/** Store online bot `botId` with a workflow that has settings, and return the workflow's ID. */
const addBot = async (botId: string, token: string) => {
  const vault = createTokenVault(VAULT_KEY, storage, { derivedKeys: true })
  await vault.store(botId, token)
  await vault.setOnline(botId, token, {
    shardCount: 1,
    gatewayUrl: 'wss://gateway.test',
    until: Date.now() + 1_000_000,
  })
  const published = await storage.publishWorkflow({
    botId,
    name: WORKFLOW,
    source: '',
    bundle: '',
    packages: [],
    grants: { operations: [], families: [], hosts: [] },
    events: ['interactionCreate'],
    intents: 1,
    route: false,
    schedules: [],
    settings: [PUBLISHED_FEATURE],
    actorId: owner.id,
  })
  await storage.setEnabledRevision(botId, WORKFLOW, 1, owner.id, new Date())
  return published.workflowId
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
  const STORAGE = { external: { address: new URL(server.connection.url).host, http: {} } }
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
            DISCORD_OAUTH_ALLOWED_USER_IDS: Object.values(SETTINGS_SERVER.members)
              .map(({ id }) => id)
              .join(','),
            DISCORD_COMMUNITY_GUILD_ID: community.guildId,
            DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
            DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
            BOT_HOSTS: { 'http://bot-host-0:3000': 'https://bot-host.test' },
            BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
            STORAGE_SECRET: server.connection.secret,
          },
          serviceBindings: { STORAGE },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: discord,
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
          serviceBindings: { STORAGE },
          durableObjects: { BOT: 'Bot' },
          outboundService: discord,
        },
      ],
    }),
  )
  await mf.ready

  workflowId = await addBot(BOT, TOKEN)
  await addBot(OTHER_BOT, OTHER_TOKEN)
  await new Promise<void>((live) => {
    void storage
      .watch({
        optOutChanged: () => {},
        botChanged: () => {},
        live,
        lost: () => {},
        serversAmong: (servers) =>
          Object.fromEntries(
            [...hosted].map(([botId, all]) => [
              shardLease(botId, 0),
              servers.filter((id) => all.includes(id)),
            ]),
          ),
      })
      .then((stop) => {
        stopWatching = stop
      })
  })
}, 120_000)

afterAll(async () => {
  await stopWatching?.()
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

beforeEach(async () => {
  hosted = new Map([
    [BOT, [SERVER]],
    [OTHER_BOT, []],
  ])
  asked = []
  down = false
  members = new Map(Object.values(SETTINGS_SERVER.members).map(({ id, roles }) => [id, roles]))
  oauth.state.guilds = [
    { id: SERVER, name: 'Weavers', icon: 'a1b2', owner: false, permissions: MANAGE_GUILD },
    { id: WITHOUT_BOT, name: 'No bot', icon: null, owner: true, permissions: '0' },
    { id: NOT_MANAGED, name: 'Just a member', icon: null, owner: false, permissions: VIEW_CHANNEL },
  ]
  await storage.deleteWorkflowValue(workflowId, `settings:autorole:${SERVER}`)
})

describe('the panels’ servers', () => {
  it('lists those the person manages that the bot is in, asking Discord as no bot', async () => {
    const token = await signIn(moderator.id)
    asked = []
    expect(await api(token, 'servers')).toEqual({
      status: 200,
      body: {
        servers: [
          {
            id: SERVER,
            name: 'Weavers',
            iconUrl: `https://cdn.discordapp.com/icons/${SERVER}/a1b2.png?size=128`,
          },
        ],
        incomplete: false,
      },
    })
    expect(asked).toEqual([])

    // One server's page asks as the bots in it alone.
    expect((await api(token, `servers/${SERVER}`)).body.incomplete).toBe(false)
    expect(new Set(asked.map((ask) => ask.token))).toEqual(new Set([`Bot ${TOKEN}`]))
  })

  it('says a server may be missing while no host answers for a bot, instead of leaving it out', async () => {
    const token = await signIn(moderator.id)
    hosted.delete(OTHER_BOT)
    expect((await api(token, 'servers')).body).toMatchObject({
      servers: [{ id: SERVER }],
      incomplete: true,
    })
    expect((await api(token, `servers/${SERVER}`)).body).toMatchObject({
      bots: [{ id: BOT }],
      incomplete: true,
    })

    hosted.delete(BOT)
    expect((await api(token, 'servers')).body).toEqual({ servers: [], incomplete: true })
    // Not 404, which would say the server isn't there.
    expect((await api(token, `servers/${SERVER}`)).status).toBe(502)
  }, 20_000)

  it('is unavailable, not missing, while Discord can’t say who the person is there', async () => {
    const token = await signIn(moderator.id)
    down = true
    expect((await api(token, `servers/${SERVER}`)).status).toBe(502)
  }, 20_000)

  it('keeps a sign-in from before the scope signed in, and says what listing needs', async () => {
    const before = await signIn(moderator.id, 'identify guilds.join')

    expect(await api(before, 'servers')).toEqual({ status: 403, body: { error: 'guilds_scope' } })
    expect((await api(before, 'bots')).status).toBe(200)
    // One server needs no list: the bot vouches for the person.
    expect((await api(before, `servers/${SERVER}`)).status).toBe(200)
  })

  it('answers the site alone, never an agent the person connected', async () => {
    oauth.state.userId = moderator.id
    oauth.state.scope = 'identify guilds.join'
    const agent = (await login(central, ORIGIN)).tokens.access_token

    expect((await api(agent, `servers/${SERVER}`)).status).toBe(403)
    expect((await set(agent, { bots: true })).status).toBe(403)
    expect(await stored()).toBeNull()
  })
})

describe('a server’s panels', () => {
  it('shows each feature with what is set, and only the roles and channels to pick from', async () => {
    const token = await signIn(moderator.id)
    await set(token, { delay: 30 })
    // From before `role` was one role: not a value it can hold, so it shows as not set.
    await storage.storeWorkflowValue(
      workflowId,
      `settings:autorole:${SERVER}`,
      JSON.stringify({ ...(await stored()), role: ['1'] }),
      1_000_000,
    )

    const { status, body } = await api(token, `servers/${SERVER}`)

    expect(status).toBe(200)
    expect(body).toMatchObject({
      server: { id: SERVER, name: 'Weavers', iconUrl: null },
      bots: [
        {
          id: BOT,
          name: 'Welcomer',
          features: [
            {
              workflow: WORKFLOW,
              name: 'autorole',
              description: 'Give new members a role',
              values: { delay: 30 },
            },
          ],
        },
      ],
      // The private channel isn't theirs to know of.
      channels: [
        {
          category: 'Lobby',
          channels: [{ name: 'Lobby' }, { name: 'general' }, { name: 'quiet' }],
        },
      ],
    })
    expect(body.roles).toEqual(
      ['admin', 'moderator', 'helper', 'integration', 'newcomer'].map((name) => ({
        id: SETTINGS_SERVER.roleIds[name as keyof typeof SETTINGS_SERVER.roleIds],
        name,
        choosable: name === 'helper' || name === 'newcomer',
      })),
    )
  })

  it('isn’t there for someone who doesn’t manage it, whatever their list of servers says', async () => {
    const token = await signIn(moderator.id)
    members.set(moderator.id, [SETTINGS_SERVER.roleIds.newcomer])
    expect((await api(token, 'servers')).body.servers).toHaveLength(1)

    expect((await api(token, `servers/${SERVER}`)).status).toBe(404)
    expect(await set(token, { bots: true })).toEqual({
      status: 422,
      body: { error: 'You need Manage Server to configure /autorole.' },
    })
    members.delete(moderator.id)
    expect((await set(token, { bots: true })).status).toBe(422)
    expect(await stored()).toBeNull()
  })

  // The slash command runs the same cases (packages/isolate/test/settings.test.ts).
  it.each(SETTINGS_CASES)('answers $by, asking for $why', async (one) => {
    const signedIn = await sessionOf(one.by)
    const answer = await set(signedIn, { [one.setting]: one.asked })

    if (one.refused === undefined) {
      expect(answer.status).toBe(200)
      expect(await stored()).toEqual({ [one.setting]: one.saved })
    } else {
      expect(answer).toEqual({
        status: 422,
        body: { error: one.refused((role) => `@${role}`) },
      })
      expect(await stored()).toBeNull()
    }
  })

  it('refuses a channel the person can’t see, or of another server', async () => {
    const token = await signIn(moderator.id)
    for (const id of [PRIVATE_CHANNEL, '999999999999999999']) {
      expect(await set(token, { quiet: [id] })).toEqual({
        status: 422,
        body: { error: "That channel isn't in this server, or you can't see it." },
      })
    }
    expect(await stored()).toBeNull()
  })

  it('changes only what is asked, turns on with nothing, resets, and logs each without a value', async () => {
    // Set by the owner, above the moderator, who changes something else beside it.
    await set(await sessionOf('owner'), {
      role: SETTINGS_SERVER.roleIds.admin,
      greeting: 'Hello',
    })
    const token = await sessionOf('moderator')
    expect((await set(token, { greeting: null, bots: true })).status).toBe(200)
    expect(await stored()).toEqual({ role: SETTINGS_SERVER.roleIds.admin, bots: true })

    expect((await api(token, `${FEATURE}/reset`, {})).status).toBe(200)
    expect(await stored()).toBeNull()
    expect((await set(token, {})).status).toBe(200)
    expect(await stored()).toEqual({})

    const [on, reset, ...rest] = await storage.changeLog(BOT, 10)
    const subject = `autorole in server ${SERVER}`
    const by = { workflowName: WORKFLOW, subject, actorId: moderator.id, via: 'dashboard' }
    expect(on).toMatchObject({ ...by, action: 'set-settings' })
    expect(reset).toMatchObject({ ...by, action: 'reset-settings' })
    expect(JSON.stringify([on, reset, ...rest])).not.toContain('Hello')
  })

  it('shows only what the running revision declares, before and after a rollback', async () => {
    const token = await signIn(moderator.id)
    await storage.publishWorkflow({
      botId: BOT,
      name: WORKFLOW,
      source: '',
      bundle: '',
      packages: [],
      grants: { operations: [], families: [], hosts: [] },
      events: [],
      intents: 1,
      route: false,
      schedules: [],
      actorId: owner.id,
    })
    await storage.setEnabledRevision(BOT, WORKFLOW, 2, owner.id, new Date())
    expect((await api(token, 'servers')).body).toEqual({ servers: [], incomplete: false })
    expect((await set(token, { bots: true })).status).toBe(404)
    await storage.setEnabledRevision(BOT, WORKFLOW, 1, owner.id, new Date())
    expect((await api(token, `servers/${SERVER}`)).status).toBe(200)
  })

  it('stops one person who asks over and over before they reach a bot, and nobody else', async () => {
    const token = await sessionOf('helper')
    const statuses: number[] = []
    for (let tries = 0; tries <= 60; tries += 1) {
      statuses.push((await api(token, 'servers/none')).status)
    }
    expect(statuses.at(-1)).toBe(429)
    asked = []
    expect((await api(token, `servers/${SERVER}`)).status).toBe(429)
    expect((await set(token, { bots: true })).status).toBe(429)
    expect(asked).toEqual([])
    expect((await api(await sessionOf('owner'), `servers/${SERVER}`)).status).toBe(200)
  })
})

/** One session per member, since every case signs one of them in. */
const sessions = new Map<CaseMember, string>()
const sessionOf = async (member: CaseMember) => {
  const { id } = SETTINGS_SERVER.members[member]
  const session = sessions.get(member) ?? (await signIn(id))
  sessions.set(member, session)
  oauth.state.userId = id
  return session
}
