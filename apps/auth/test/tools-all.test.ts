import {
  createHandoff,
  createSecretVault,
  createTokenVault,
  deriveVaultKeys,
  tokenMark,
} from '@textile/bot-host'
import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ACTIVITY_BYTES_LIMIT } from '../../../packages/isolate/src/activities.ts'
import { SOURCE_LIMIT_BYTES } from '../../../packages/isolate/src/manage.ts'
import {
  community,
  discordOAuth,
  login,
  loginConfig,
  siteLogin,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain } from './workerd.ts'

/**
 * Central with `TOOLS_ON_WORKER` set to `all`: every MCP message but a voice tool's call answered
 * on Cloudflare. The auth Worker, the broker, and the storage Worker as wrangler bundles them;
 * the bundling and dispatch Workers are fakes that record what central sends them and answer as
 * the real ones do; Discord's API answers the bot's own token.
 */
const ORIGIN = 'https://staging.textile.test'
const HUMAN = '234567890123456789'
const BOT = { id: '345678901234567890', username: 'Textile Test' }
const TOKEN = `${Buffer.from(BOT.id).toString('base64')}.G1x2y3.private-real`
/** A bot the signed-in person never supplied the token of, whose team makes them Read-only. */
const TEAM_BOT = '345678901234567999'
const TEAM_TOKEN = `${Buffer.from(TEAM_BOT).toString('base64')}.T3a4m5.private-team`
const VAULT_KEY = Buffer.alloc(32, 9)
const BUNDLER_SECRET = 'bundler-secret'
const DISPATCH_SECRET = 'dispatch-secret'

/** The bundling Worker: a bundle for any workflow, a script compiled, and no hard-coded IDs. */
const BUNDLER = `
const calls = []
export default {
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/calls') return Response.json(calls)
    if (request.headers.get('authorization') !== 'Bearer ${BUNDLER_SECRET}') return new Response(null, { status: 401 })
    const body = await request.json()
    calls.push({ path: pathname, source: body.source })
    if (pathname === '/script') return Response.json({ code: 'compiled:' + body.source })
    if (pathname === '/ids') return Response.json({ ids: [], collectors: [] })
    return Response.json({ bundle: 'bundled:' + body.source, packages: [] })
  },
}
`

/**
 * The dispatch Worker: a probe finds a message listener, a script returns 42, and a deploy is
 * taken. It records what each request named, and the most scripts it had running at once.
 */
const DISPATCH = `
const calls = []
let running = 0
let peak = 0
export default {
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/calls') return Response.json(calls)
    if (pathname === '/peak') return Response.json(peak)
    if (request.headers.get('authorization') !== 'Bearer ${DISPATCH_SECRET}') return new Response(null, { status: 401 })
    const body = await request.json()
    calls.push({ path: pathname, ...body })
    // Revision 3 of 'counter' is one whose user Worker won't upload.
    if (pathname === '/deploy' && body.name === 'counter' && body.revision === 3)
      return new Response('Cloudflare refused the upload.', { status: 502 })
    // The bot's database: one table, a write and a read that both need their preview's token, and SQL D1 refuses.
    if (pathname === '/database') {
      // A plain read answers as a dispatch Worker from before changedDb does, without it.
      const changed = (rowsWritten) => (rowsWritten > 0 || body.sql.startsWith('WITH') ? { changedDb: rowsWritten > 0 } : {})
      const ran = (rows, rowsWritten = 0) =>
        Response.json({ ran: true, statements: [{ rows, rowCount: rows.length, rowsRead: rows.length, rowsWritten, durationMs: 1, sizeAfter: 8192, ...changed(rowsWritten) }] })
      if (body.sql.includes('sqlite_master')) return ran([{ name: 'scores', sql: 'CREATE TABLE scores (player TEXT, score INTEGER)' }])
      if (body.sql.startsWith('SELECT * FROM "scores"')) return ran([{ player: 'mia', score: 3 }])
      if (/^(INSERT|WITH)/.test(body.sql)) {
        if (body.previewToken === undefined)
          return Response.json({ ran: false, sql: body.sql, params: [], database: 'textile-bot', previewToken: 'preview-1', expiresAt: '2026-12-11T19:00:00.000Z' })
        if (body.previewToken !== 'preview-1') return Response.json({ error: 'That preview expired or was spent. Preview the write again.' }, { status: 422 })
        return body.sql.startsWith('WITH') ? ran([{ n: 1 }]) : ran([], 1)
      }
      return Response.json({ error: 'near "SELEC": syntax error' }, { status: 422 })
    }
    if (pathname === '/scripts' && body.kind === 'probe')
      return Response.json({
        outcome: { outcome: 'completed', result: { events: ['messageCreate'], intents: 513, route: false, schedules: [], commands: [], settings: [] }, logs: [] },
        denied: [],
      })
    if (pathname === '/scripts') {
      running++
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 100))
      running--
      return Response.json({ outcome: { outcome: 'completed', result: 42, logs: [] }, denied: [] })
    }
    return Response.json({})
  },
}
`

/** Discord's API for the bot's own token, the sign-in fake for the rest, and the bot host. */
const NETWORK = `
const forwarded = []
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.hostname === 'calls.test') return Response.json(forwarded)
    if (url.hostname === 'bot-host.test') {
      forwarded.push(JSON.parse(await request.text()).params?.name ?? 'message')
      return Response.json({ jsonrpc: '2.0', id: 1, result: { forwarded: true } })
    }
    if (url.hostname === 'discord.com' && request.headers.get('authorization') === 'Bot ${TOKEN}') {
      const route = url.pathname.replace('/api/v10', '')
      if (route === '/users/@me') return Response.json({ id: '${BOT.id}', username: '${BOT.username}', bot: true })
      if (route === '/applications/@me') return Response.json({ id: '${BOT.id}', flags: 0 })
      return Response.json({ message: 'Unknown', code: 10003 }, { status: 404 })
    }
    // Another bot, whose Discord team gives the signed-in person the Read-only role.
    if (url.hostname === 'discord.com' && request.headers.get('authorization') === 'Bot ${TEAM_TOKEN}') {
      const route = url.pathname.replace('/api/v10', '')
      if (route === '/users/@me') return Response.json({ id: '${TEAM_BOT}', username: 'Team Bot', bot: true })
      if (route === '/applications/@me')
        return Response.json({
          id: '${TEAM_BOT}',
          flags: 0,
          owner: { id: 'team' },
          team: { owner_user_id: '111111111111111111', members: [{ membership_state: 2, role: 'read_only', user: { id: '${HUMAN}' } }] },
        })
      return Response.json({ message: 'Unknown', code: 10003 }, { status: 404 })
    }
    return env.DISCORD.fetch(request)
  },
}
`

const oauth = discordOAuth()
let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let accessToken: string
/** The same person's login on the site, whose dashboard no agent's login reaches. */
let siteToken: string

const central = {
  fetch: async (request: Request) => {
    const response = await mf.dispatchFetch(request.url, {
      ...(await plain(request)),
      redirect: 'manual',
    })
    return new Response(response.body, response)
  },
}

/** One MCP message as an agent sends it, signed in, as the bot. */
const send = async (method: string, params: Record<string, unknown> = {}) => {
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
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  // One JSON message, or an event stream whose `data:` line holds it.
  const text = await response.text()
  const data = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? text)
  return JSON.parse(data) as { result?: Record<string, unknown> & { isError?: boolean } }
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const { result } = await send('tools/call', { name, arguments: args })
  if (result === undefined) throw new Error(`${name} answered no result`)
  return result as { isError?: boolean; structuredContent: { data: unknown } }
}

const callsOf = async <A>(worker: string, url: string): Promise<A> =>
  (await (await mf.getWorker(worker)).fetch(url)).json() as Promise<A>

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
            BOT_HOSTS: {
              'http://textile-bot-host-0.textile-bot-host:3000': 'https://bot-host.test',
            },
            BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
            STORAGE_SECRET: server.connection.secret,
            TOOLS_ON_WORKER: 'all',
            ACTIVITY_HOST: 'activities.textile.test',
            BUNDLER_SECRET,
            DISPATCH_SECRET,
          },
          serviceBindings: { STORAGE: storageBinding, BUNDLER: 'bundler', DISPATCH: 'dispatch' },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: 'network',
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
          outboundService: 'network',
        },
        {
          compatibilityDate: auth.compatibilityDate,
          name: 'bundler',
          modules: true,
          script: BUNDLER,
        },
        {
          compatibilityDate: auth.compatibilityDate,
          name: 'dispatch',
          modules: true,
          script: DISPATCH,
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
  accessToken = (await login(central, ORIGIN)).tokens.access_token
  siteToken = await siteLogin(central, ORIGIN)
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

describe('every tool but voice on central', () => {
  it('lists every tool, voice included, without asking a bot host', async () => {
    const { result } = await send('tools/list')
    const names = ((result?.tools ?? []) as Array<{ name: string }>).map(({ name }) => name)
    expect(names).toEqual(
      expect.arrayContaining([
        'discord_api_read',
        'discord_script_run',
        'discord_workflow_publish',
        'discord_secret_set',
        'discord_voice_join',
      ]),
    )
    expect(await callsOf('network', 'https://calls.test/')).toEqual([])
  })

  it('runs a script compiled on the bundling Worker, on the dispatch Worker, as the agent’s token', async () => {
    const result = await call('discord_script_run', {
      source: 'export default async () => 42',
      grants: { families: ['message'] },
    })
    expect(result.structuredContent.data).toMatchObject({ outcome: 'completed', result: 42 })
    const [script] = (
      await callsOf<Array<Record<string, unknown>>>('dispatch', 'https://d/calls')
    ).filter(({ kind }) => kind === 'script')
    expect(script).toMatchObject({
      botId: BOT.id,
      script: 'compiled:export default async () => 42',
      grants: { operations: [], families: ['message'], hosts: [] },
      // The broker runs it as the token this agent's call was checked with.
      tokenMark: tokenMark(TOKEN),
    })
  })

  it('runs one script at a time for a bot, as a bot host does', async () => {
    const script = { source: 'export default async () => 42', grants: { families: ['message'] } }
    const results = await Promise.all([
      call('discord_script_run', script),
      call('discord_script_run', script),
    ])

    expect(results.map((result) => result.structuredContent.data)).toMatchObject([
      { outcome: 'completed', result: 42 },
      { outcome: 'completed', result: 42 },
    ])
    expect(await callsOf<number>('dispatch', 'https://d/peak')).toBe(1)
  })

  it('publishes an Activity of the full size it may have, beside a source of the full size', async () => {
    const page = '<!doctype html>'
    const line = '// A comment, as long as a line of code is\n'
    const published = await call('discord_workflow_publish', {
      name: 'board',
      source: line.repeat(Math.floor(SOURCE_LIMIT_BYTES / line.length)),
      grants: {},
      activity: {
        'index.html': page,
        'model.bin': {
          base64: Buffer.alloc(ACTIVITY_BYTES_LIMIT - page.length, 1).toString('base64'),
        },
      },
    })

    expect(published.isError).toBeFalsy()
    expect(published.structuredContent.data).toMatchObject({
      activity: `activities.textile.test/${BOT.id}/board`,
    })
  })

  it('publishes and enables a workflow through storage, the bundling Worker, and the dispatch Worker', async () => {
    const published = await call('discord_workflow_publish', {
      name: 'greeter',
      source: "client.on('messageCreate', () => {})",
      grants: {},
    })
    expect(published.isError).toBeFalsy()
    const enabled = await call('discord_workflow_enable', { name: 'greeter' })
    expect(enabled.isError).toBeFalsy()

    const [revision] = await storage.enabledRevisions(BOT.id)
    expect(revision).toMatchObject({ name: 'greeter', revision: 1, intents: 513 })
    // By the broker, with the key central doesn't hold.
    expect(revision?.seal).toMatch(/^v2\./)
    const dispatched = await callsOf<Array<Record<string, unknown>>>('dispatch', 'https://d/calls')
    expect(dispatched).toContainEqual(
      expect.objectContaining({
        path: '/scripts',
        kind: 'probe',
        script: expect.stringMatching(/^bundled:/),
      }),
    )
    expect(dispatched).toContainEqual(
      expect.objectContaining({ path: '/deploy', botId: BOT.id, revision: 1 }),
    )
    const listed = await call('discord_workflow_list')
    expect(JSON.stringify(listed.structuredContent.data)).toContain('greeter')
  })

  it('has the broker seal a secret, which bot hosts open, so central never holds the key', async () => {
    const set = await call('discord_secret_set', { name: 'API_KEY', value: 'private-api-key' })
    expect(set.isError).toBeFalsy()
    const opened = await createSecretVault(VAULT_KEY, storage, { derivedKeys: true }).load(BOT.id, [
      'API_KEY',
    ])
    expect(opened).toEqual(new Map([['API_KEY', 'private-api-key']]))
  })

  it('sends only voice tools’ calls to the bot host', async () => {
    await call('discord_voice_join', { guildId: BOT.id, channelId: BOT.id }).catch(() => undefined)
    expect(await callsOf('network', 'https://calls.test/')).toEqual(['discord_voice_join'])
  })
})

describe("the dashboard's workflows", () => {
  /** A dashboard API request, signed in on the site as the agent's person. */
  const dashboard = async (path: string) => {
    const response = await central.fetch(
      new Request(`${ORIGIN}/api/dashboard/${path}`, {
        headers: { authorization: `Bearer ${siteToken}` },
      }),
    )
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  it('shows a managed bot’s workflows, revisions with their source, and runs, as the tools read them', async () => {
    await call('discord_workflow_publish', {
      name: 'counter',
      source: "client.on('messageCreate', () => {})",
      grants: {},
    })
    await call('discord_workflow_publish', {
      name: 'counter',
      source: "client.on('messageCreate', () => console.log('two'))",
      grants: {},
    })
    // The bot host stores the token it brought the bot online with; the agent's calls link it.
    await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(BOT.id, TOKEN)
    await call('discord_workflow_list')

    await expect
      .poll(async () => (await dashboard(`bots/${BOT.id}/workflows`)).body)
      .toMatchObject({
        bot: { id: BOT.id, running: false, refused: false },
        workflows: {
          workflows: expect.arrayContaining([
            expect.objectContaining({ name: 'counter', latestRevision: 2, enabled: null }),
          ]),
        },
      })

    const counter = await dashboard(`bots/${BOT.id}/workflows/counter`)
    expect(counter.status).toBe(200)
    expect(counter.body).toMatchObject({
      revisions: [
        { revision: 2, publishedBy: HUMAN, client: 'Test MCP client' },
        { revision: 1, publishedBy: HUMAN, client: 'Test MCP client' },
      ],
      runs: [],
    })

    const first = await dashboard(`bots/${BOT.id}/workflows/counter/revisions/1`)
    expect(first.body).toMatchObject({
      revision: {
        revision: 1,
        source: "client.on('messageCreate', () => {})",
        client: 'Test MCP client',
      },
    })
    // Runs need only the bundle; the page never gets it.
    expect(first.body.revision).not.toHaveProperty('bundle')
  })

  it("tells someone nothing about a bot they don't manage, or a workflow that isn't there", async () => {
    expect((await dashboard('bots/999999999999999999/workflows')).status).toBe(404)
    expect((await dashboard(`bots/${BOT.id}/workflows/missing`)).status).toBe(404)
    expect((await dashboard(`bots/${BOT.id}/workflows/counter/revisions/9`)).status).toBe(404)
    expect((await dashboard(`bots/${BOT.id}/workflows/counter/revisions/x`)).status).toBe(404)
    // Past the safe integers, it never reads as the latest revision.
    const huge = '9'.repeat(400)
    expect((await dashboard(`bots/${BOT.id}/workflows/counter/revisions/${huge}`)).status).toBe(404)
  })

  /** A dashboard change, signed in as the agent's person. */
  const change = async (path: string, body?: unknown) => {
    const response = await central.fetch(
      new Request(`${ORIGIN}/api/dashboard/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${siteToken}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  const running = async () =>
    (await storage.enabledRevisions(BOT.id)).find(({ name }) => name === 'counter')?.revision

  it('enables, rolls back, disables, and deletes a workflow as the person, keeping the running revision when an upload fails', async () => {
    const counter = `bots/${BOT.id}/workflows/counter`
    expect(await change(`${counter}/enable`, { revision: 2 })).toEqual({
      status: 200,
      body: { done: 'enable' },
    })
    expect(await running()).toBe(2)
    // Rolling back is enabling an older revision.
    expect((await change(`${counter}/enable`, { revision: 1 })).status).toBe(200)
    expect(await running()).toBe(1)
    const [latest] = await storage.changeLog(BOT.id, 1)
    expect(latest).toMatchObject({
      workflowName: 'counter',
      action: 'enable',
      revision: 1,
      actorId: HUMAN,
      via: 'dashboard',
    })

    // Revision 3's user Worker won't upload, so revision 1 keeps running and the person is told.
    await call('discord_workflow_publish', {
      name: 'counter',
      source: "client.on('messageCreate', () => console.log('three'))",
      grants: {},
    })
    const failed = await change(`${counter}/enable`)
    expect(failed.status).toBe(422)
    expect(String(failed.body.error)).toContain('Revision 1 stays enabled and running')
    expect(await running()).toBe(1)

    expect((await change(`${counter}/disable`)).status).toBe(200)
    expect(await running()).toBeUndefined()
    expect((await change(`${counter}/delete`)).status).toBe(200)
    expect((await dashboard(counter)).status).toBe(404)
  })

  it('changes nothing on a bot the person doesn’t manage, or with a revision that isn’t one', async () => {
    expect((await change('bots/999999999999999999/workflows/greeter/disable')).status).toBe(404)
    expect((await change(`bots/${BOT.id}/workflows/greeter/rename`)).status).toBe(404)
    expect((await change(`bots/${BOT.id}/workflows/greeter/enable`, { revision: 0 })).status).toBe(
      400,
    )
    expect(
      (await change(`bots/${BOT.id}/workflows/greeter/enable`, { revision: '1' })).status,
    ).toBe(400)
  })

  it('browses and edits a workflow’s stored values within its limits, and cancels its schedules', async () => {
    await call('discord_workflow_publish', {
      name: 'notes',
      source: "client.on('messageCreate', () => {})",
      grants: {},
    })
    const notes = `bots/${BOT.id}/workflows/notes`
    for (const key of ['a', 'b', 'c'])
      expect((await change(`${notes}/values/set`, { key, value: `"${key}"` })).status).toBe(200)
    expect((await dashboard(`${notes}/values`)).body).toEqual({
      values: [
        { key: 'a', value: '"a"' },
        { key: 'b', value: '"b"' },
        { key: 'c', value: '"c"' },
      ],
      more: false,
    })
    expect((await dashboard(`${notes}/values?after=a`)).body).toMatchObject({
      values: [{ key: 'b' }, { key: 'c' }],
    })
    // The runs' own limits hold: JSON only, and keys of at most 512 bytes.
    const notJson = await change(`${notes}/values/set`, { key: 'd', value: 'hello' })
    expect(notJson).toMatchObject({ status: 422, body: { error: expect.stringContaining('JSON') } })
    const long = await change(`${notes}/values/set`, { key: 'k'.repeat(513), value: '1' })
    expect(long).toMatchObject({ status: 422, body: { error: expect.stringContaining('512') } })
    expect((await change(`${notes}/values/delete`, { key: 'b' })).status).toBe(200)
    expect((await dashboard(`${notes}/values`)).body.values).toHaveLength(2)
    // The editor's indentation is never stored, so it never counts against the limit.
    await change(`${notes}/values/set`, { key: 'a', value: '{\n  "n": [1, 2]\n}' })
    expect((await dashboard(`${notes}/values`)).body.values).toContainEqual({
      key: 'a',
      value: '{"n":[1,2]}',
    })
    // A number JSON can't keep would come back null, so it's refused, inside an array too.
    const huge = await change(`${notes}/values/set`, { key: 'a', value: '{"n":[1e309]}' })
    expect(huge).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('too large') },
    })

    // Another workflow's sooner schedules never crowd this one's out.
    const greeterId = await storage.workflowIdOf(BOT.id, 'greeter')
    await storage.addSchedule(
      {
        workflowId: greeterId ?? '',
        handler: 'other',
        payload: '{}',
        cron: null,
        dueAt: new Date(),
      },
      10,
    )
    const workflowId = (await storage.loadRevisionSource(BOT.id, 'notes', 1))?.workflowId ?? ''
    const id = await storage.addSchedule(
      {
        workflowId,
        handler: 'remind',
        payload: '{}',
        cron: null,
        dueAt: new Date(Date.now() + 60_000),
      },
      10,
    )
    expect((await dashboard(notes)).body.schedules).toMatchObject([{ id, handler: 'remind' }])
    expect((await change(`${notes}/schedules/cancel`, { id })).status).toBe(200)
    expect((await dashboard(notes)).body.schedules).toEqual([])
    const again = await change(`${notes}/schedules/cancel`, { id })
    expect(again).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('already') },
    })
  })

  it('keeps the bot online, and lets it go offline at once unless its workflows are enabled', async () => {
    const bot = async () => (await dashboard(`bots/${BOT.id}/workflows`)).body.bot
    const enabled = await storage.enabledRevisions(BOT.id)
    for (const { name } of enabled) await change(`bots/${BOT.id}/workflows/${name}/disable`)
    await storage.takeBotRequests()

    expect((await change(`bots/${BOT.id}/keep-online`)).status).toBe(200)
    expect(await bot()).toMatchObject({ running: false, kept: true })
    expect(await storage.takeBotRequests()).toEqual([{ botId: BOT.id, handoff: null }])
    const sealed = (await storage.loadBot(BOT.id))?.sealedToken ?? ''
    await storage.setBotOnline(BOT.id, sealed, {
      shardCount: 1,
      gatewayUrl: 'wss://gateway.test',
      until: Date.now() + 60_000,
    })
    expect(await bot()).toMatchObject({ running: true, shards: [null], kept: true })

    expect((await change(`bots/${BOT.id}/go-offline`)).status).toBe(200)
    expect(await bot()).toMatchObject({ running: false, kept: false })

    for (const { name, revision } of enabled)
      await change(`bots/${BOT.id}/workflows/${name}/enable`, { revision })
    expect(await change(`bots/${BOT.id}/go-offline`)).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('Enabled workflows keep it online') },
    })
  })

  it('sets and deletes the bot’s secrets by name, never showing a value', async () => {
    const secrets = `bots/${BOT.id}/secrets`
    expect((await change(`${secrets}/set`, { name: 'WEBHOOK_KEY', value: 'private' })).status).toBe(
      200,
    )
    const listed = await dashboard(`bots/${BOT.id}/workflows`)
    expect(listed.body.secrets).toContainEqual({ name: 'WEBHOOK_KEY', setAt: expect.any(String) })
    expect(JSON.stringify(listed.body)).not.toContain('private')
    const opened = await createSecretVault(VAULT_KEY, storage, { derivedKeys: true }).load(BOT.id, [
      'WEBHOOK_KEY',
    ])
    expect(opened).toEqual(new Map([['WEBHOOK_KEY', 'private']]))
    // The tools' own name rule holds.
    const bad = await change(`${secrets}/set`, { name: 'not a name', value: 'x' })
    expect(bad.status).toBe(422)
    expect((await change(`${secrets}/delete`, { name: 'WEBHOOK_KEY' })).status).toBe(200)
    expect((await dashboard(`bots/${BOT.id}/workflows`)).body.secrets).not.toContainEqual(
      expect.objectContaining({ name: 'WEBHOOK_KEY' }),
    )
  })

  it('reads the bot’s database, and writes only with the token its preview answered', async () => {
    expect((await dashboard(`bots/${BOT.id}/database`)).body).toEqual({
      tables: [{ name: 'scores', sql: 'CREATE TABLE scores (player TEXT, score INTEGER)' }],
      more: false,
    })
    expect((await dashboard(`bots/${BOT.id}/database/tables/scores?offset=0`)).body).toEqual({
      rows: [{ player: 'mia', score: 3 }],
      more: false,
    })
    // A page is read one row past itself, so a full last page offers no empty next one.
    const sql = (await callsOf<Array<{ path: string; sql: string }>>('dispatch', 'https://d/calls'))
      .filter(({ path }) => path === '/database')
      .map((call) => call.sql)
    expect(sql).toContainEqual('SELECT * FROM "scores" LIMIT 51 OFFSET 0')
    expect(sql).toContainEqual(expect.stringMatching(/sqlite_master[\s\S]*LIMIT 100 OFFSET 0$/))
    expect((await dashboard(`bots/${BOT.id}/database/tables/scores?offset=-1`)).status).toBe(400)
    // A name that reads as two statements is never browsed.
    const split = await dashboard(`bots/${BOT.id}/database/tables/a%3Bb`)
    expect(split).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('console') },
    })

    const query = `bots/${BOT.id}/database/query`
    const insert = "INSERT INTO scores VALUES ('sam', 1)"
    const preview = await change(query, { sql: insert })
    expect(preview).toMatchObject({ status: 200, body: { ran: false, previewToken: 'preview-1' } })
    const stale = await change(query, { sql: insert, previewToken: 'old' })
    expect(stale).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('expired') },
    })
    const written = await change(query, { sql: insert, previewToken: 'preview-1' })
    expect(written).toMatchObject({
      status: 200,
      body: { ran: true, statements: [{ rowsWritten: 1 }] },
    })
    // A read that takes a preview, as a WITH does, runs with its token and changes nothing.
    const total = 'WITH totals AS (SELECT 1 AS n) SELECT n FROM totals'
    expect((await change(query, { sql: total })).body).toMatchObject({ ran: false })
    const read = await change(query, { sql: total, previewToken: 'preview-1' })
    expect(read).toMatchObject({
      status: 200,
      body: { ran: true, statements: [{ rows: [{ n: 1 }] }] },
    })
    // D1's own refusal reaches the person as it is.
    const broken = await change(query, { sql: 'SELEC 1' })
    expect(broken).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('syntax error') },
    })
    expect(
      (await change('bots/999999999999999999/database/query', { sql: 'SELECT 1' })).status,
    ).toBe(404)
  })

  it('shows a bot its Discord team names the person on, only to look when they’re Read-only', async () => {
    // A bot host stored its token; the person never called with it.
    await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(TEAM_BOT, TEAM_TOKEN)
    // Listing finds it, though nobody has called with it or opened it: its team was never read.
    expect((await dashboard('bots')).body.bots).toContainEqual(
      expect.objectContaining({ id: TEAM_BOT, role: 'view' }),
    )
    const team = `bots/${TEAM_BOT}`
    const shown = await dashboard(`${team}/workflows`)
    expect(shown).toMatchObject({ status: 200, body: { bot: { id: TEAM_BOT, role: 'view' } } })
    // Looking works; every change is refused, a database write included, preview or token.
    expect((await dashboard(`${team}/database`)).status).toBe(200)
    const readOnly = expect.stringContaining('Read-only')
    for (const [path, body] of [
      [`${team}/workflows/notes/disable`, {}],
      [`${team}/secrets/set`, { name: 'KEY', value: 'x' }],
      [`${team}/database/query`, { sql: "INSERT INTO scores VALUES ('x', 1)" }],
      [`${team}/database/query`, { sql: 'SELECT 1', previewToken: 'preview-1' }],
    ] as const) {
      expect(await change(path, body)).toMatchObject({ status: 422, body: { error: readOnly } })
    }
    const read = await change(`${team}/database/query`, { sql: 'SELECT * FROM "scores"' })
    expect(read).toMatchObject({ status: 200, body: { ran: true } })
  })

  it('takes a bot’s token once Discord says it’s the bot’s, never echoing it', async () => {
    const another = await change('tokens', { token: TEAM_TOKEN, bot: BOT.id })
    expect(another).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('another bot') },
    })
    const refused = await change('tokens', {
      token: `${Buffer.from(BOT.id).toString('base64')}.G1x2y3.reset-since`,
    })
    expect(refused).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining('refused') },
    })

    await storage.takeBotRequests()
    const replaced = await change('tokens', { token: TOKEN, bot: BOT.id })
    expect(replaced).toEqual({ status: 200, body: { botId: BOT.id } })
    // As an agent call with it would, it asks a bot host to bring the bot online with it.
    await expect
      .poll(async () => (await storage.takeBotRequests()).map(({ botId }) => botId))
      .toContain(BOT.id)
    expect(JSON.stringify([another, refused, replaced])).not.toContain('private-real')
  })

  it('makes whoever brings a bot’s token its manager, whatever their access before', async () => {
    // Read-only on the team bot until now: holding its token is managing it.
    const bot = `bots/${TEAM_BOT}`
    expect((await dashboard(`${bot}/workflows`)).body).toMatchObject({ bot: { role: 'view' } })
    expect(await change('tokens', { token: TEAM_TOKEN })).toEqual({
      status: 200,
      body: { botId: TEAM_BOT },
    })
    expect((await dashboard(`${bot}/workflows`)).body).toMatchObject({ bot: { role: 'manage' } })
  })

  it('queues a token an agent brings once Discord accepts it, and a call with the old one never displaces it', async () => {
    const old = `${Buffer.from(BOT.id).toString('base64')}.G1x2y3.before-reset`
    await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(BOT.id, old)
    await storage.takeBotRequests()
    /** An MCP request from an agent holding `token`. */
    const listAs = (token: string) =>
      central.fetch(
        new Request(`${ORIGIN}/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'x-discord-bot-token': token,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2025-06-18',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      )
    // The reset token, which Discord accepts, then the old one, which it refuses.
    expect((await listAs(TOKEN)).status).toBe(200)
    expect((await listAs(old)).status).not.toBe(200)
    const handoff = createHandoff('a-bot-host-secret-of-at-least-32-characters')
    await expect
      .poll(async () => {
        const [request] = await storage.takeBotRequests()
        return request === undefined ? undefined : handoff.open(BOT.id, request.handoff ?? '')
      })
      .toBe(TOKEN)
  })

  it('logs each change the tests above made, by what it touched and where it came from, never a value', async () => {
    const vault = createTokenVault(VAULT_KEY, storage, { derivedKeys: true })
    // A bot host stores the token the agent above brought: only now is it a token change, theirs.
    await vault.store(BOT.id, TOKEN)
    // Bringing the stored token again, and storing it again, changes nothing.
    expect((await change('tokens', { token: TOKEN, bot: BOT.id })).status).toBe(200)
    await vault.store(BOT.id, TOKEN)
    // The same token brought from the dashboard after a reset is the dashboard's change.
    const old = `${Buffer.from(BOT.id).toString('base64')}.G1x2y3.before-reset`
    await vault.store(BOT.id, old)
    expect((await change('tokens', { token: TOKEN, bot: BOT.id })).status).toBe(200)
    await vault.store(BOT.id, TOKEN)
    // And in a call central forwards to a bot host unchecked, it's the agent's, once the host
    // checks and stores it, however soon after the call reaches it.
    await vault.store(BOT.id, old)
    await call('discord_voice_join', { guildId: BOT.id, channelId: BOT.id }).catch(() => undefined)
    await vault.store(BOT.id, TOKEN)
    // Deleting a value already gone changes nothing.
    const notes = `bots/${BOT.id}/workflows/notes`
    expect((await change(`${notes}/values/delete`, { key: 'b' })).status).toBe(200)
    await call('discord_secret_set', { name: 'AGENT_KEY', value: 'agent-private' })
    const log = await storage.changeLog(BOT.id, 100)
    const seen = log.map(({ workflowName, action, subject, via }) => ({
      workflowName,
      action,
      subject,
      via,
    }))
    // Newest first.
    expect(seen[0]).toEqual({
      workflowName: null,
      action: 'set-secret',
      subject: 'AGENT_KEY',
      via: 'agent',
    })
    /** How many entries record `action`; a refused change records none. */
    const counted = (action: string, subject?: string) =>
      seen.filter(
        (entry) => entry.action === action && (subject ?? entry.subject) === entry.subject,
      )
    expect(counted('publish')).toContainEqual(
      expect.objectContaining({ workflowName: 'notes', via: 'agent' }),
    )
    expect(counted('set-value')).toEqual(
      ['a', 'c', 'b', 'a'].map((key) => ({
        workflowName: 'notes',
        action: 'set-value',
        subject: key,
        via: 'dashboard',
      })),
    )
    expect(counted('delete-value')).toEqual([
      { workflowName: 'notes', action: 'delete-value', subject: 'b', via: 'dashboard' },
    ])
    expect(counted('cancel-schedule')).toEqual([
      { workflowName: 'notes', action: 'cancel-schedule', subject: 'remind', via: 'dashboard' },
    ])
    for (const action of ['set-secret', 'delete-secret']) {
      expect(counted(action, 'WEBHOOK_KEY')).toEqual([
        { workflowName: null, action, subject: 'WEBHOOK_KEY', via: 'dashboard' },
      ])
    }
    // The write; the read that took a preview changed nothing, so it isn't one.
    expect(counted('write-database')).toEqual([
      {
        workflowName: null,
        action: 'write-database',
        subject: 'INSERT INTO scores',
        via: 'dashboard',
      },
    ])
    // Each token a bot host stored in place of another, or first, as the agent's at the top.
    expect(counted('set-token')).toEqual(
      ['agent', 'dashboard', 'agent', 'agent'].map((via) => ({
        workflowName: null,
        action: 'set-token',
        subject: null,
        via,
      })),
    )
    // Another bot's changes are its own: its stored token, brought again, changed nothing.
    expect(await storage.changeLog(TEAM_BOT, 100)).toEqual([])
    const shown = JSON.stringify([log, (await dashboard(`bots/${BOT.id}/workflows`)).body])
    for (const value of ['private', 'sam', '[1,2]', TOKEN]) expect(shown).not.toContain(value)
  })
})
