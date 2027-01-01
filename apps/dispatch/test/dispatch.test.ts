import { createRequire } from 'node:module'
import { createSecretVault, createTokenVault, deriveVaultKeys, tokenMark } from '@textile/bot-host'
import { compileScript, remoteDispatch } from '@textile/isolate'
import { INTERACTION_ADMISSION_MS, makeBroker, withSecrets } from '@textile/isolate/cloud'
import {
  type ActivityFile,
  type Storage,
  termsOf,
  type WorkflowGrants,
  type WorkflowRevision,
} from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Effect } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dryRun } from '../../auth/test/workerd.ts'
import { OAUTH_CALLS_PER_MINUTE, REFUSED_PER_CALLER } from '../../broker/src/activity.ts'
import {
  BUNDLER_SECRET,
  D1_POOL,
  D1_TOKEN,
  fakeBundler,
  fakeCloudflare,
  fakeDiscord,
  NAMESPACE_TOKEN,
} from './fakes.ts'

/**
 * Inbound routes end to end without Cloudflare: the dispatch Worker and the broker as wrangler
 * bundles them for staging, the storage Worker, and stand-ins for Cloudflare's API and dispatch
 * namespace (Worker Loader) and for Discord, all in workerd.
 */
const BOT = { id: '345678901234567890', username: 'Textile Test' }
/** A second bot, whose database is its own. */
const OTHER_BOT = '456789012345678901'
const TOKEN = 'private-bot-token'
const VAULT_KEY = Buffer.alloc(32, 7)
const HUMAN = '234567890123456789'
const CHANNEL = '123456789012345678'
const COMPATIBILITY_DATE = '2026-10-01'
const ORIGIN = 'https://staging.textile.test'
/** Webhook requests one caller, and all callers, may send in 10 seconds here: more than any other test sends. */
const CALLER_LIMIT = 60
const TOTAL_LIMIT = 150
/** The same for Activity requests: from one zone's Workers, and from everyone. */
const WORKER_LIMIT = 200
const ACTIVITY_LIMIT = 400
/** Where the dispatch Worker serves Discord Activities. */
const ACTIVITIES = 'https://activities.textile.test'

/**
 * The modules of the Worker in `app` as `wrangler deploy --env staging` would upload them: its
 * bundle, and the text modules it imports.
 */
const bundle = async (app: string) => {
  const { cwd: _cwd, ...built } = await dryRun(app, (file) => file.endsWith('.txt'))
  return built
}

/** A workflow that answers its route by posting the request's text as the bot. */
const POSTER = `
import { Client } from 'discord.js'

const client = new Client({ intents: [] })

export default {
  async fetch(request) {
    const { text } = await request.json()
    await client.rest.post('/channels/${CHANNEL}/messages', { body: { content: text } })
    console.log('posted', text)
    return new Response('posted as ' + client.user.username)
  },
}
`

/** How long the `slow` request's listener runs, past which the `fast` one would have waited. */
const LISTENER_MS = 2_000

/**
 * A workflow whose requests overlap in one isolate. `slow` starts a listener that outlasts it and
 * logs on both sides of `fast`; each answers with how many requests the isolate was serving, which
 * only the global object, not the module, can count. After the overlap, each logs what its module
 * holds, and that `schedule()` still knows its export: an invalid date is refused only after that.
 */
const OVERLAP = `
import { Client } from 'discord.js'
import { schedule } from 'textile'

const client = new Client({ intents: [] })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
globalThis.serving ??= 0
let current
export const later = () => {}

client.on('slow', async () => {
  await sleep(${LISTENER_MS})
  console.log('slow listener done')
})

export default {
  async fetch(request) {
    const { name } = await request.json()
    serving += 1
    const alongside = serving
    current = name
    try {
      console.log('start', name)
      if (name === 'slow') {
        client.emit('slow')
        await sleep(${LISTENER_MS / 4})
      }
      const refused = await schedule(new Date(Number.NaN), later).catch((error) => error)
      console.log('end', current, refused.message)
      return new Response(name + ' ' + alongside)
    } finally {
      serving -= 1
    }
  },
}
`

const NO_GRANTS: WorkflowGrants = { operations: [], families: [], hosts: [] }
const SECRET = 'whsec_fixture-value'

/** A workflow that answers with its declared secret, logs it, and with `?leak` throws it. */
const SECRET_READER = `
import { secrets } from 'textile'

export default {
  async fetch(request) {
    const value = await secrets.get('API_KEY')
    console.log('read', value)
    const asked = new URL(request.url).searchParams
    if (asked.has('wait')) await new Promise((resolve) => setTimeout(resolve, Number(asked.get('wait'))))
    if (asked.has('pad')) throw new Error('p'.repeat(Number(asked.get('pad'))) + value)
    if (asked.has('leak')) throw new Error('leaked ' + value)
    return new Response(value)
  },
}
`
/** How long into a waiting run the test sets its secret anew. */
const ROTATE_AFTER_MS = 500
/** What a record keeps of a run's error, `RUN_LOG_LIMIT_CHARS` in packages/isolate/src/runs.ts. */
const ERROR_LIMIT_CHARS = 16 * 1024

/** The records of workflow `name`'s runs, newest first, as their error and logs. */
const recorded = async (name: string) =>
  (await storage.workflowRuns(BOT.id, { name, since: new Date(0), limit: 10 })).map(
    ({ outcome, error, logs }) => ({ outcome, error, logs }),
  )

/** What bot hosts post runs with. */
const DISPATCH_SECRET = 'dispatch-secret'
const GUILD = '111111111111111111'
const INTERACTION_TOKEN = 'interaction-token-value'

/** A workflow that answers messages and slash commands, and its yearly schedule. */
const LISTENER = `
import { Client, Events } from 'discord.js'

const client = new Client({ intents: [], schedules: ['0 0 1 1 *'] })

client.on(Events.MessageCreate, async (message) => {
  console.log('heard', message.content)
  await message.channel.send('echo ' + message.content)
})
client.on(Events.InteractionCreate, async (interaction) => {
  console.log('answering', interaction.token)
  await interaction.reply('pong')
})
client.on('schedule', ({ cron }) => console.log('tick', cron))
`
const LISTENER_GRANTS: WorkflowGrants = {
  operations: ['create_message'],
  families: ['interaction', 'webhook'],
  hosts: [],
}

const message = (content: string) => ({
  t: 'MESSAGE_CREATE',
  d: {
    id: '900000000000000002',
    channel_id: CHANNEL,
    guild_id: GUILD,
    author: { id: '234567890123456789', username: 'someone', discriminator: '0', avatar: null },
    content,
    timestamp: new Date().toISOString(),
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mentions: [],
    mention_roles: [],
    attachments: [],
    embeds: [],
    pinned: false,
    type: 0,
  },
})

const slashCommand = {
  t: 'INTERACTION_CREATE',
  d: {
    id: '900000000000000003',
    application_id: BOT.id,
    type: 2,
    token: INTERACTION_TOKEN,
    version: 1,
    guild_id: GUILD,
    channel_id: CHANNEL,
    channel: { id: CHANNEL, type: 0, guild_id: GUILD },
    member: {
      user: { id: '234567890123456789', username: 'someone', discriminator: '0', avatar: null },
      roles: [],
      joined_at: new Date().toISOString(),
      permissions: '0',
    },
    data: { id: '900000000000000004', name: 'ping', type: 1 },
    app_permissions: '0',
    locale: 'en-US',
    entitlements: [],
    authorizing_integration_owners: {},
    context: 0,
  },
}

/** Post one run, or to `path`, as a bot host does, signed with `secret`. */
const post = async (body: unknown, secret = DISPATCH_SECRET, path = '/runs') =>
  (await worker('dispatch')).fetch(`https://staging-dispatch.textile.test${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

/** How long the fake API takes over each upload from now on. */
const uploadsTake = async (ms: number) =>
  (await worker('cloudflare')).fetch(`https://api.test/__delay?ms=${ms}`, { method: 'PUT' })

/** How long an uploaded Worker takes to reach the namespace from now on. */
const uploadsArriveAfter = async (ms: number) =>
  (await worker('cloudflare')).fetch(`https://api.test/__delay?arrival=${ms}`, { method: 'PUT' })

let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let mf: Miniflare
/** Where the dispatch Worker answers, as bot hosts reach it. */
let dispatchUrl: URL

const worker = (name: string) => mf.getWorker(name)

const discordCalls = async () =>
  (await (await worker('discord')).fetch('https://calls.test/')).json() as Promise<
    ReadonlyArray<{ method: string; url: string; authorization: string | null; body: string }>
  >

/** Seal a revision's terms, as publishing does. */
const seal = async (revision: WorkflowRevision, files: ReadonlyArray<ActivityFile> = []) => {
  const { workflowId, revision: number } = revision
  const vault = createSecretVault(VAULT_KEY, storage, { derivedKeys: true })
  const sealed = await vault.sealTerms(revision, termsOf(revision, files))
  await storage.sealRevision(workflowId, number, null, sealed)
}

/** Publish and enable `source` as workflow `name`, as a bot host would. */
const enable = async (
  name: string,
  source: string,
  grants: WorkflowGrants,
  secrets: ReadonlyArray<string> = [],
  {
    schedules = [],
    since = new Date(),
    legacy = false,
    database = false,
    botId = BOT.id,
    activity = [],
    sealed = true,
  }: {
    schedules?: ReadonlyArray<string>
    since?: Date
    /** Stored with no bundle, as revisions were before revisions kept one. */
    legacy?: boolean
    /** Declares the bot's database. */
    database?: boolean
    botId?: string
    /** Carries a Discord Activity's files. */
    activity?: ReadonlyArray<ActivityFile>
    /** Whether publishing sealed it, as it does since revisions are. */
    sealed?: boolean
  } = {},
) => {
  const published = await storage.publishWorkflow({
    botId,
    name,
    source,
    bundle: await compileScript(source),
    packages: [],
    grants,
    events: [],
    intents: 0,
    route: true,
    schedules,
    secrets,
    database,
    activity,
    actorId: HUMAN,
  })
  if (legacy) {
    // No parts, no bundle: as revisions were stored before revisions kept one.
    await server.sql(
      'DELETE FROM workflow_bundle_parts WHERE workflow_id = ? AND revision = ?',
      published.workflowId,
      published.revision,
    )
  }
  if (sealed) await seal({ ...published, ...(legacy && { bundle: null }) }, activity)
  // Its schedules owe every tick after `since`.
  await storage.setEnabledRevision(botId, name, published.revision, HUMAN, since)
  return published
}

const request = async (path: string, body?: unknown) =>
  (await worker('dispatch')).fetch(`${ORIGIN}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

beforeAll(async () => {
  const [dispatch, broker] = await Promise.all([bundle('dispatch'), bundle('broker')])
  server = await storageServer()
  storage = await server.connect()
  const tokens = createTokenVault(VAULT_KEY, storage, { derivedKeys: true })
  await tokens.store(BOT.id, TOKEN)
  await tokens.store(OTHER_BOT, 'other-bot-token')
  const storageBinding = {
    external: { address: new URL(server.connection.url).host, http: {} },
  }
  const shared = { compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ['nodejs_compat'] }
  // Runs in the workerd bot hosts run user code in today. The one wrangler pins can't `require`
  // `node:process` from a CommonJS module that Worker Loader loads, as discord.js does.
  process.env.MINIFLARE_WORKERD_PATH = createRequire(import.meta.url)('workerd').default
  // Miniflare 5 still takes its version 4 options, which say the most here in the fewest words.
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        // As it runs once every revision is sealed, and as it does until then.
        ...(['dispatch', 'dispatch-before-seals'] as const).map((name) => ({
          ...shared,
          name,
          ...dispatch,
          bindings: {
            CLOUDFLARE_ACCOUNT_ID: 'account',
            DISPATCH_NAMESPACE: 'textile-test',
            CLOUDFLARE_NAMESPACE_TOKEN: NAMESPACE_TOKEN,
            STORAGE_SECRET: server.connection.secret,
            DISPATCH_SECRET,
            FIRE_SCHEDULES: 'on',
            BUNDLER_SECRET,
            CLOUDFLARE_D1_TOKEN: D1_TOKEN,
            ACTIVITY_HOST: new URL(ACTIVITIES).hostname,
            SEALED_REVISIONS_ONLY: name === 'dispatch' ? 'on' : 'off',
          },
          serviceBindings: {
            DISPATCHER: { name: 'cloudflare', entrypoint: 'Namespace' },
            STORAGE: storageBinding,
            BUNDLER: 'bundler',
          },
          ratelimits: {
            ROUTES_PER_CALLER: {
              namespace_id: '1',
              simple: { limit: CALLER_LIMIT, period: 10 },
            },
            ROUTES_IN_TOTAL: { namespace_id: '2', simple: { limit: TOTAL_LIMIT, period: 10 } },
            ACTIVITIES_PER_WORKER: {
              namespace_id: '3',
              simple: { limit: WORKER_LIMIT, period: 10 },
            },
            ACTIVITIES_IN_TOTAL: {
              namespace_id: '4',
              simple: { limit: ACTIVITY_LIMIT, period: 10 },
            },
          },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: 'cloudflare',
        })),
        {
          ...shared,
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
          outboundService: 'discord',
        },
        {
          ...shared,
          name: 'cloudflare',
          modules: true,
          script: fakeCloudflare,
          workerLoaders: { LOADER: {} },
          d1Databases: [...D1_POOL],
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
        },
        { ...shared, name: 'discord', modules: true, script: fakeDiscord(BOT) },
        {
          ...shared,
          name: 'bundler',
          modules: true,
          script: fakeBundler(await compileScript(LISTENER)),
        },
      ],
    }),
  )
  dispatchUrl = await mf.ready
  delete process.env.MINIFLARE_WORKERD_PATH
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

describe('inbound routes on the dispatch Worker', () => {
  it('uploads the revision, runs it, and sends its Discord calls with the bot token', async () => {
    await enable('poster', POSTER, { operations: ['create_message'], families: [], hosts: [] })

    const response = await request(`/workflows/${BOT.id}/poster`, { text: 'hello' })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe(`posted as ${BOT.username}`)
    expect(response.headers.get('content-security-policy')).toBe('sandbox')
    const uploads = (await (await worker('cloudflare')).fetch('https://api.test/__uploads')).json()
    expect(await uploads).toEqual([
      {
        name: expect.stringMatching(/^wf-[0-9a-f]{32}-1-[0-9a-f]{10}$/),
        metadata: expect.objectContaining({
          main_module: 'entry.js',
          compatibility_flags: ['nodejs_compat'],
          tags: [
            `bot-${BOT.id}`,
            expect.stringMatching(/^workflow-/),
            expect.stringMatching(/^runtime-[0-9a-f]{10}$/),
          ],
          bindings: [],
        }),
      },
    ])
    const posted = (await discordCalls()).filter(({ method }) => method === 'POST')
    expect(posted).toEqual([
      {
        method: 'POST',
        url: `https://discord.com/api/v10/channels/${CHANNEL}/messages`,
        authorization: `Bot ${TOKEN}`,
        body: JSON.stringify({ content: 'hello' }),
      },
    ])
    await expect
      .poll(async () =>
        storage.workflowRuns(BOT.id, { name: 'poster', since: new Date(0), limit: 10 }),
      )
      .toEqual([
        expect.objectContaining({
          event: 'HTTP POST',
          outcome: 'completed',
          logs: ['posted hello'],
        }),
      ])
  })

  it('serves a route request a bot host passes on, whatever status the workflow answers, and only with the secret', async () => {
    const REDIRECT = `
      export default {
        fetch: async (request) => new Response(await request.text(), { status: 302 }),
      }
    `
    await enable('passed-on', REDIRECT, NO_GRANTS)
    const passOn = async (secret: string) =>
      remoteDispatch({ url: dispatchUrl.href, secret }).route(
        {
          botId: BOT.id,
          name: 'passed-on',
          request: {
            method: 'POST',
            url: `${ORIGIN}/workflows/${BOT.id}/passed-on`,
            headers: [],
            body: Buffer.from('hello').toString('base64'),
          },
        },
        AbortSignal.timeout(20_000),
      )

    const answered = await passOn(DISPATCH_SECRET)

    expect(answered.status).toBe(302)
    expect(await answered.text()).toBe('hello')
    await expect(passOn('wrong-secret')).rejects.toThrow('answered 401')
  })

  it("refuses a call the revision's grants don't cover, and records why", async () => {
    await enable('ungranted', POSTER, { operations: [], families: [], hosts: [] })
    const before = (await discordCalls()).length

    const response = await request(`/workflows/${BOT.id}/ungranted`, { text: 'hello' })

    expect(response.status).toBe(502)
    expect((await discordCalls()).slice(before)).toEqual([])
    await expect
      .poll(async () =>
        storage.workflowRuns(BOT.id, { name: 'ungranted', since: new Date(0), limit: 10 }),
      )
      .toEqual([
        expect.objectContaining({
          outcome: 'threw',
          error: expect.stringContaining('create_message is not granted'),
        }),
      ])
  })

  it('answers 404 for a workflow that is not enabled', async () => {
    await enable('switched-off', POSTER, {
      operations: ['create_message'],
      families: [],
      hosts: [],
    })
    await storage.setEnabledRevision(BOT.id, 'switched-off', null, HUMAN, new Date())

    const response = await request(`/workflows/${BOT.id}/switched-off`, { text: 'hello' })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'not_found' })
  })

  it('keeps overlapping requests in one isolate apart: their module, logs, and what they wait for', async () => {
    await enable('overlap', OVERLAP, { operations: [], families: [], hosts: [] })
    const path = `/workflows/${BOT.id}/overlap`
    // Uploads the user Worker and starts its isolate, so the two below share it.
    expect(await (await request(path, { name: 'warm' })).text()).toBe('warm 1')

    const slow = request(path, { name: 'slow' })
    await new Promise((resolve) => setTimeout(resolve, LISTENER_MS / 8))
    const started = Date.now()
    const fast = await request(path, { name: 'fast' })

    // It ran beside `slow`, and didn't wait for `slow`'s listener.
    expect(await fast.text()).toBe('fast 2')
    expect(Date.now() - started).toBeLessThan(LISTENER_MS / 2)
    expect(await (await slow).text()).toBe('slow 1')
    await expect
      .poll(async () =>
        (await storage.workflowRuns(BOT.id, { name: 'overlap', since: new Date(0), limit: 10 }))
          .map(({ logs }) => logs)
          .sort(),
      )
      .toEqual([
        ['start fast', "end fast schedule()'s `when` is an invalid Date."],
        ['start slow', "end slow schedule()'s `when` is an invalid Date.", 'slow listener done'],
        ['start warm', "end warm schedule()'s `when` is an invalid Date."],
      ])
  })

  it('serves a declared secret through both brokers, and keeps its value out of run records', async () => {
    // Set before the derived keys were on, as staging's are: under the vault key itself.
    await createSecretVault(VAULT_KEY, storage).set(BOT.id, 'API_KEY', SECRET)
    await enable('secret-reader', SECRET_READER, NO_GRANTS, ['API_KEY'])

    // A bot host's broker reads it, and with the derived keys on seals it again as it does.
    const vault = createSecretVault(VAULT_KEY, storage, { derivedKeys: true })
    const host = withSecrets(
      makeBroker({
        operations: [],
        grants: NO_GRANTS,
        discord: () => Effect.die('No Discord call here'),
        onDenied: () => {},
      }),
      ['API_KEY'],
      () => vault.load(BOT.id, ['API_KEY']),
      [],
      (error) => {
        throw error
      },
    )
    const read = await host(new Request('https://secrets.textile.internal/?name=API_KEY'))
    expect(await read.json()).toBe(SECRET)
    await expect
      .poll(async () => (await storage.loadSealedSecrets(BOT.id, ['API_KEY']))[0]?.sealedValue)
      .toMatch(/^v2\./)

    // The dispatch Worker's broker reads the same secret.
    const response = await request(`/workflows/${BOT.id}/secret-reader`)
    expect(await response.text()).toBe(SECRET)

    // A run that leaks it is recorded without it.
    expect((await request(`/workflows/${BOT.id}/secret-reader?leak`)).status).toBe(502)
    await expect
      .poll(async () =>
        (
          await storage.workflowRuns(BOT.id, {
            name: 'secret-reader',
            since: new Date(0),
            limit: 10,
          })
        ).map(({ outcome, error, logs }) => ({ outcome, error, logs })),
      )
      .toEqual([
        { outcome: 'threw', error: 'Error: leaked [redacted]', logs: ['read [redacted]'] },
        { outcome: 'completed', error: null, logs: ['read [redacted]'] },
      ])
  })

  it('redacts the value a run read even when the secret is set anew before its record', async () => {
    const vault = createSecretVault(VAULT_KEY, storage, { derivedKeys: true })
    await vault.set(BOT.id, 'API_KEY', SECRET)
    await enable('rotation', SECRET_READER, NO_GRANTS, ['API_KEY'])
    // Uploads the user Worker first, so the run below reads within its first moments.
    expect(await (await request(`/workflows/${BOT.id}/rotation`)).text()).toBe(SECRET)

    const leaking = request(`/workflows/${BOT.id}/rotation?wait=${ROTATE_AFTER_MS * 3}&leak`)
    await new Promise((resolve) => setTimeout(resolve, ROTATE_AFTER_MS))
    await vault.set(BOT.id, 'API_KEY', 'whsec_rotated-value')

    expect((await leaking).status).toBe(502)
    await expect
      .poll(async () => (await recorded('rotation'))[0])
      .toEqual({ outcome: 'threw', error: 'Error: leaked [redacted]', logs: ['read [redacted]'] })
  })

  it('redacts a secret before cutting a long error to size, so no part of it is kept', async () => {
    const fragment = SECRET.slice(0, 5)
    await createSecretVault(VAULT_KEY, storage, { derivedKeys: true }).set(
      BOT.id,
      'API_KEY',
      SECRET,
    )
    await enable('straddle', SECRET_READER, NO_GRANTS, ['API_KEY'])
    // `Error: ` and the padding end five characters before the limit, inside the secret.
    const pad = ERROR_LIMIT_CHARS - 'Error: '.length - fragment.length

    expect((await request(`/workflows/${BOT.id}/straddle?pad=${pad}`)).status).toBe(502)

    await expect.poll(async () => (await recorded('straddle'))[0]?.error).toBeTruthy()
    const [run] = await recorded('straddle')
    // Redacted whole, then cut: the cut falls inside `[redacted]`, never inside the secret.
    expect(run?.error).toMatch(/p\[reda \[truncated\]$/)
    expect(run?.error).not.toContain(fragment)
  })
})

describe('Gateway events and schedules on the dispatch Worker', () => {
  const runOf = async (name: string, input: unknown, receivedAt = Date.now()) => {
    const revision = await storage.loadWorkflowRevision(BOT.id, name)
    return {
      botId: BOT.id,
      workflowId: revision?.workflowId,
      revision: revision?.revision,
      user: { id: BOT.id, username: BOT.username, discriminator: '0', avatar: null, bot: true },
      input,
      receivedAt,
    }
  }

  it('runs an event a bot host posts, as the bot, and records it', async () => {
    await enable('listener', LISTENER, LISTENER_GRANTS)
    const before = (await discordCalls()).length

    const response = await post(await runOf('listener', { event: message('hi') }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ outcome: 'completed' })
    expect((await discordCalls()).slice(before)).toEqual([
      {
        method: 'POST',
        url: `https://discord.com/api/v10/channels/${CHANNEL}/messages`,
        authorization: `Bot ${TOKEN}`,
        body: expect.stringContaining('"content":"echo hi"'),
      },
    ])
    await expect
      .poll(async () => (await recorded('listener'))[0])
      .toEqual({ outcome: 'completed', error: null, logs: ['heard hi'] })
  })

  it('answers an interaction with its own token, which its record never shows', async () => {
    const before = (await discordCalls()).length

    const response = await post(await runOf('listener', { event: slashCommand }))

    expect(await response.json()).toEqual({ outcome: 'completed' })
    const [callback] = (await discordCalls()).slice(before)
    expect(callback).toMatchObject({
      method: 'POST',
      url: expect.stringContaining(
        `/interactions/900000000000000003/${INTERACTION_TOKEN}/callback`,
      ),
      authorization: null,
    })
    await expect
      .poll(async () => (await recorded('listener'))[0])
      .toEqual({ outcome: 'completed', error: null, logs: ['answering [redacted]'] })
  })

  it('lets a run message a granted agent as the person it answers, and as nobody else', async () => {
    const SENDER = `
      import { Client, Events } from 'discord.js'
      import { agents } from 'textile'

      const client = new Client({ intents: [] })
      client.on(Events.MessageCreate, async ({ author, content }) => {
        console.log(await agents.deliver('helper', { author: { id: author.id } }))
        if (content === 'forge') await agents.deliver('helper', { author: { id: '${BOT.id}' } })
      })
    `
    // Stored with no list of agents, as revisions were before agents took a grant.
    await enable('ungranted-sender', SENDER, NO_GRANTS)
    await enable('sender', SENDER, { ...NO_GRANTS, agents: ['helper'] })

    await post(await runOf('ungranted-sender', { event: message('hi') }))
    await post(await runOf('sender', { event: message('hi') }))
    const forged = message('forge')
    await post(
      await runOf('sender', { event: { ...forged, d: { ...forged.d, id: '900000000000000009' } } }),
    )

    await expect
      .poll(() => recorded('ungranted-sender'))
      .toMatchObject([{ outcome: 'threw', error: expect.stringContaining('grants.agents') }])
    // No agent is connected here, so what is let through finds it offline.
    await expect
      .poll(() => recorded('sender'))
      .toMatchObject([
        { outcome: 'threw', error: expect.stringContaining('author'), logs: ['offline'] },
        { outcome: 'completed', logs: ['offline'] },
      ])
  })

  it('skips an interaction that arrives too late to be answered in time', async () => {
    const late = Date.now() - 5_000

    const response = await post(await runOf('listener', { event: slashCommand }, late))

    expect(await response.json()).toEqual({ outcome: 'skipped' })
    await expect
      .poll(async () => (await recorded('listener'))[0])
      .toEqual({
        outcome: 'skipped',
        error: 'It could not start within 2000 ms.',
        logs: [],
      })
  })

  it('refuses a run without the secret, and runs nothing for a revision that is not enabled', async () => {
    const runs = (await recorded('listener')).length
    const posted = await runOf('listener', { event: message('stale') })

    expect((await post(posted, 'wrong-secret')).status).toBe(401)
    expect((await post({ ...posted, revision: 99 })).status).toBe(409)

    expect(await recorded('listener')).toHaveLength(runs)
  })

  it('fires each schedule tick once from its cron trigger, however often the trigger runs', async () => {
    // Enabled before the last 1 January, so its yearly schedule owes that one tick.
    const since = new Date(Date.UTC(new Date().getUTCFullYear() - 1, 11, 31))
    await enable('yearly', LISTENER, LISTENER_GRANTS, [], { schedules: ['0 0 1 1 *'], since })
    const dispatch = await worker('dispatch')

    await dispatch.scheduled({ cron: '* * * * *' })
    await dispatch.scheduled({ cron: '* * * * *' })

    await expect
      .poll(async () => recorded('yearly'))
      .toEqual([{ outcome: 'completed', error: null, logs: ['tick 0 0 1 1 *'] }])
    const [workflow] = (await storage.scheduledWorkflows()).filter(({ name }) => name === 'yearly')
    expect(workflow?.cursor.getTime()).toBeGreaterThan(since.getTime())
  })

  it("keeps a tick due while the bot's user can't be read, and fires it once it can", async () => {
    // No token is stored for this bot yet, so its broker can't ask Discord who it is.
    const botId = '567890123456789012'
    const since = new Date(Date.UTC(new Date().getUTCFullYear() - 1, 11, 31))
    await enable('yearly', LISTENER, LISTENER_GRANTS, [], {
      schedules: ['0 0 1 1 *'],
      since,
      botId,
    })
    const dispatch = await worker('dispatch')
    const outcomes = async () =>
      (await storage.workflowRuns(botId, { since: new Date(0), limit: 10 })).map(
        ({ outcome }) => outcome,
      )

    await dispatch.scheduled({ cron: '* * * * *' })
    expect(await outcomes()).toEqual([])
    await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(botId, 'late-token')
    await dispatch.scheduled({ cron: '* * * * *' })

    await expect.poll(outcomes).toEqual(['completed'])
  })

  it('fires work a run scheduled once, from its cron trigger, with its payload', async () => {
    const TEMP_BAN = `
      import { schedule } from 'textile'

      export async function lift({ userId }) {
        console.log('lifted', userId)
      }

      export default {
        async fetch(request) {
          const { userId } = await request.json()
          // Due at once, so the next trigger lifts it.
          return new Response(await schedule(0, lift, { userId }))
        },
      }
    `
    await enable('temp-ban', TEMP_BAN, NO_GRANTS)
    expect((await request(`/workflows/${BOT.id}/temp-ban`, { userId: HUMAN })).status).toBe(200)
    const dispatch = await worker('dispatch')

    await dispatch.scheduled({ cron: '* * * * *' })
    await dispatch.scheduled({ cron: '* * * * *' })

    await expect
      .poll(async () => recorded('temp-ban'))
      .toEqual([
        { outcome: 'completed', error: null, logs: [`lifted ${HUMAN}`] },
        // The route request that scheduled it.
        { outcome: 'completed', error: null, logs: [] },
      ])
  })

  /** The interaction callbacks Discord received since `before` calls. */
  const callbacksSince = async (before: number) =>
    (await discordCalls()).slice(before).filter(({ url }) => url.includes('/callback'))

  it('runs scheduled work it claimed though another revision is enabled right after', async () => {
    const LATER = `
      export const lift = () => console.log('lifted')
      export default { fetch: () => new Response('ok') }
    `
    const { workflowId } = await enable('claimed', LATER, NO_GRANTS)
    // The claim deletes the call, and at that moment revision 2 takes over.
    await server.sql(`CREATE TRIGGER update_on_claim AFTER DELETE ON workflow_schedules
      WHEN old.workflow_id = '${workflowId}'
      BEGIN UPDATE workflows SET enabled_revision = 2 WHERE id = old.workflow_id; END`)
    const dueAt = new Date()
    await storage.addSchedule(
      { workflowId, handler: 'lift', payload: '{}', cron: null, dueAt },
      1000,
    )

    try {
      await (await worker('dispatch')).scheduled({ cron: '* * * * *' })
    } finally {
      await server.sql('DROP TRIGGER update_on_claim')
    }

    await expect
      .poll(() => recorded('claimed'))
      .toEqual([{ outcome: 'completed', error: null, logs: ['lifted'] }])
  })

  it('skips an interaction whose first upload outlasts its deadline, running nothing', async () => {
    await enable('slow-upload', LISTENER, LISTENER_GRANTS)
    await uploadsTake(INTERACTION_ADMISSION_MS + 500)
    const before = (await discordCalls()).length
    try {
      const response = await post(await runOf('slow-upload', { event: slashCommand }))

      expect(await response.json()).toEqual({ outcome: 'skipped' })
    } finally {
      await uploadsTake(0)
    }
    expect(await callbacksSince(before)).toEqual([])
    await expect
      .poll(async () => recorded('slow-upload'))
      .toEqual([{ outcome: 'skipped', error: 'It could not start within 2000 ms.', logs: [] }])
  })

  it('answers an interaction whose fresh upload reaches the namespace late in its admission', async () => {
    await enable('late-arrival', LISTENER, LISTENER_GRANTS)
    // Most of the 2 s admission: the run must look again before it ends, not only after.
    await uploadsArriveAfter(1600)
    try {
      const response = await post(await runOf('late-arrival', { event: slashCommand }))

      expect(await response.json()).toEqual({ outcome: 'completed' })
    } finally {
      await uploadsArriveAfter(0)
    }
  })

  it('answers the first interaction in time once its revision was uploaded as it was enabled', async () => {
    const { workflowId, name, revision } = await enable('uploaded-ahead', LISTENER, LISTENER_GRANTS)
    expect(
      (await post({ botId: BOT.id, workflowId, name, revision }, DISPATCH_SECRET, '/deploy'))
        .status,
    ).toBe(204)
    // Uploads are slow from now on, but this revision needs none.
    await uploadsTake(INTERACTION_ADMISSION_MS + 500)
    const before = (await discordCalls()).length
    try {
      const response = await post(await runOf('uploaded-ahead', { event: slashCommand }))

      expect(await response.json()).toEqual({ outcome: 'completed' })
    } finally {
      await uploadsTake(0)
    }
    expect(await callbacksSince(before)).toHaveLength(1)
  })

  it("seeds a revision enabled under an earlier runtime with the event's cache slice, so a delete reads the message it removed", async () => {
    const enabled = await enable(
      'deletes',
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('messageDelete', (message) => console.log('deleted', message.content, 'in', message.channel.name))
`,
      LISTENER_GRANTS,
    )
    // Its user Worker was uploaded before this runtime, which knew nothing of slices.
    const before = `wf-${enabled.workflowId.replaceAll('-', '')}-${enabled.revision}`
    const stale = new FormData()
    stale.set(
      'metadata',
      JSON.stringify({
        main_module: 'entry.js',
        compatibility_date: '2026-10-01',
        compatibility_flags: [],
        tags: [`bot-${BOT.id}`, `workflow-${enabled.workflowId}`],
      }),
    )
    const staleEntry = `export default { fetch: () => Response.json({ outcome: 'completed', result: null, logs: ['earlier runtime'] }) }`
    stale.set(
      'entry.js',
      new Blob([staleEntry], { type: 'application/javascript+module' }),
      'entry.js',
    )
    // Encoded here: a FormData body loses its boundary crossing into Miniflare.
    const encoded = new Response(stale)
    const uploaded = await (await worker('cloudflare')).fetch(
      `https://api.test/client/v4/accounts/account/workers/dispatch/namespaces/textile-test/scripts/${before}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${NAMESPACE_TOKEN}`,
          'content-type': encoded.headers.get('content-type') ?? '',
        },
        body: await encoded.arrayBuffer(),
      },
    )
    expect(uploaded.status).toBe(200)
    const { d: cached } = message('gone now')

    const response = await post(
      await runOf('deletes', {
        event: { t: 'MESSAGE_DELETE', d: { id: cached.id, channel_id: CHANNEL, guild_id: GUILD } },
        slice: {
          guild: { id: GUILD, name: 'Textile', roles: [] },
          channel: { id: CHANNEL, type: 0, name: 'general', guild_id: GUILD },
          message: cached,
        },
      }),
    )

    expect(await response.json()).toEqual({ outcome: 'completed' })
    await expect
      .poll(async () => (await recorded('deletes'))[0])
      .toEqual({ outcome: 'completed', error: null, logs: ['deleted gone now in general'] })
  })

  it('starts each run in a warm isolate with nothing of the last: its module, clients, and caches', async () => {
    await enable(
      'warm',
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
let inModule = 0
const count = () => {
  inModule += 1
  globalThis.inIsolate = (globalThis.inIsolate ?? 0) + 1
  return 'run ' + inModule + ' of the module, ' + inIsolate + ' of the isolate'
}
client.on('guildCreate', (guild) => console.log('joined', guild.name, count()))
client.on('voiceStateUpdate', (before) => console.log('was in', before.channelId, count()))
`,
      NO_GRANTS,
    )
    const joined = {
      event: {
        t: 'GUILD_CREATE',
        d: { id: GUILD, name: 'Textile', roles: [], channels: [], members: [], emojis: [] },
      },
    }
    const voice = (channelId: string | null) => ({
      event: {
        t: 'VOICE_STATE_UPDATE',
        d: { guild_id: GUILD, user_id: HUMAN, channel_id: channelId, session_id: 'session' },
      },
    })

    for (const input of [joined, joined, voice('133456789012345678'), voice(null)]) {
      expect(await (await post(await runOf('warm', input))).json()).toEqual({
        outcome: 'completed',
      })
    }

    await expect
      .poll(async () => (await recorded('warm')).flatMap(({ logs }) => logs).sort())
      .toEqual([
        'joined Textile run 1 of the module, 1 of the isolate',
        'joined Textile run 1 of the module, 2 of the isolate',
        'was in null run 1 of the module, 3 of the isolate',
        'was in null run 1 of the module, 4 of the isolate',
      ])
  })

  it('hands voiceStateUpdate the channel a member left, from the cache slice', async () => {
    await enable(
      'voice',
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('voiceStateUpdate', (before, after) =>
  console.log(before.channelId, before.channel?.name, '->', after.channelId))
`,
      LISTENER_GRANTS,
    )
    const user = '234567890123456789'
    const lounge = '133456789012345678'

    const response = await post(
      await runOf('voice', {
        event: {
          t: 'VOICE_STATE_UPDATE',
          d: { guild_id: GUILD, user_id: user, channel_id: null, session_id: 'session' },
        },
        slice: {
          guild: { id: GUILD, name: 'Textile', roles: [] },
          voiceState: { user_id: user, channel_id: lounge, session_id: 'session' },
          voiceChannel: { id: lounge, type: 2, name: 'lounge', guild_id: GUILD },
        },
      }),
    )

    expect(await response.json()).toEqual({ outcome: 'completed' })
    await expect
      .poll(async () => (await recorded('voice'))[0])
      .toEqual({ outcome: 'completed', error: null, logs: [`${lounge} lounge -> null`] })
  })

  it('runs a revision stored before bundles, built from its source by the bundling Worker', async () => {
    await enable('legacy', LISTENER, LISTENER_GRANTS, [], { legacy: true })
    expect((await storage.loadWorkflowRevision(BOT.id, 'legacy'))?.bundle).toBeNull()

    const response = await post(await runOf('legacy', { event: message('old') }))

    expect(await response.json()).toEqual({ outcome: 'completed' })
    const asked = await (await worker('bundler')).fetch('https://bundler.test/__requests')
    expect(await asked.json()).toEqual([
      {
        authorization: `Bearer ${BUNDLER_SECRET}`,
        workflow: { source: LISTENER, dependencies: {} },
      },
    ])
    await expect
      .poll(async () => (await recorded('legacy'))[0])
      .toEqual({ outcome: 'completed', error: null, logs: ['heard old'] })
  })

  it('uploads an enabled revision with no user Worker under this runtime from its cron trigger, ahead of its first run', async () => {
    // Enabled in storage alone, as a revision enabled before a release that changes the runtime.
    const enabled = await enable('rolled-out', LISTENER, LISTENER_GRANTS)
    const uploadsOfIt = async () =>
      (
        (await (await (await worker('cloudflare')).fetch('https://api.test/__uploads')).json()) as {
          name: string
          metadata: { tags?: string[] }
        }[]
      ).filter(({ metadata }) => metadata.tags?.includes(`workflow-${enabled.workflowId}`))
    expect(await uploadsOfIt()).toEqual([])

    await (await worker('dispatch')).scheduled({ cron: '* * * * *' })

    await expect
      .poll(async () => (await uploadsOfIt()).map(({ name }) => name))
      .toEqual([expect.stringMatching(/^wf-[0-9a-f]{32}-1-[0-9a-f]{10}$/)])
    // Already uploaded, so its first interaction starts at once, however long an upload takes.
    await uploadsTake(INTERACTION_ADMISSION_MS + 500)
    try {
      const response = await post(await runOf('rolled-out', { event: slashCommand }))
      expect(await response.json()).toEqual({ outcome: 'completed' })
    } finally {
      await uploadsTake(0)
    }
  })
})

/**
 * A purchase as Solum makes one, as the docs show it: a ledger row whose NOT NULL cost comes from
 * the balance only when it covers the cost, and the debit, in one batch. A purchase the balance
 * can't cover fails whole.
 */
const SHOP = `
import { db } from 'textile'

export default {
  async fetch(request) {
    const { member, item, cost } = await request.json()
    try {
      await db.batch([
        db
          .prepare(
            'INSERT INTO ledger (member, item, cost) VALUES (?1, ?2, (SELECT ?3 FROM balances WHERE member = ?1 AND coins >= ?3))',
          )
          .bind(member, item, cost),
        db.prepare('UPDATE balances SET coins = coins - ?2 WHERE member = ?1').bind(member, cost),
      ])
      return Response.json({ bought: true })
    } catch {
      return Response.json({ bought: false })
    }
  },
}
`

/** Another workflow of the same bot, which reads a member's balance from the shop's table. */
const TELLER = `
import { db } from 'textile'

export default {
  async fetch(request) {
    const member = new URL(request.url).searchParams.get('member')
    return Response.json(await db.prepare('SELECT coins FROM balances WHERE member = ?').bind(member).first())
  },
}
`

/** Counts the shop's tables in the database its run sees. */
const TABLES = `
import { db } from 'textile'

export default {
  async fetch() {
    const sql = "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('ledger', 'balances')"
    return Response.json(await db.prepare(sql).first('n'))
  },
}
`

const MEMBER = '234567890123456789'

describe("a bot's database", () => {
  const client = () => remoteDispatch({ url: dispatchUrl.href, secret: DISPATCH_SECRET })
  /** Preview `sql`, then run it with the preview's token, as an agent does. */
  const write = async (sql: string, params: ReadonlyArray<string> = [], botId = BOT.id) => {
    const preview = await client().query({ botId, sql, params })
    if (preview.ran) throw new Error(`${sql} ran without a preview`)
    return client().query({ botId, sql, params, previewToken: preview.previewToken })
  }
  const databases = async () =>
    (await (await worker('cloudflare')).fetch('https://api.test/__databases')).json() as Promise<{
      databases: ReadonlyArray<{ uuid: string; name: string; location: string }>
      creations: number
    }>
  const deploy = async (botId: string, name: string) => {
    const revision = await storage.loadWorkflowRevision(botId, name)
    const response = await post(
      { botId, workflowId: revision?.workflowId, name, revision: revision?.revision },
      DISPATCH_SECRET,
      '/deploy',
    )
    expect(response.status).toBe(204)
  }

  it("is created once, when the bot's first workflow that declares it is uploaded, and bound to each", async () => {
    await enable('shop', SHOP, NO_GRANTS, [], { database: true })
    await enable('teller', TELLER, NO_GRANTS, [], { database: true })

    await deploy(BOT.id, 'shop')
    await deploy(BOT.id, 'teller')

    expect(await databases()).toEqual({
      databases: [{ uuid: 'D1_0', name: `textile-test-bot-${BOT.id}`, location: 'enam' }],
      creations: 1,
    })
    const uploads = (await (
      await (await worker('cloudflare')).fetch('https://api.test/__uploads')
    ).json()) as ReadonlyArray<{ name: string; metadata: { tags: string[]; bindings: unknown[] } }>
    const workflowIds = await Promise.all(
      ['shop', 'teller'].map(
        async (name) => (await storage.loadWorkflowRevision(BOT.id, name))?.workflowId,
      ),
    )
    expect(
      uploads
        .filter(({ metadata }) =>
          workflowIds.some((id) => metadata.tags.includes(`workflow-${id}`)),
        )
        .map(({ metadata }) => metadata.bindings),
    ).toEqual([[{ type: 'd1', name: 'DB', id: 'D1_0' }], [{ type: 'd1', name: 'DB', id: 'D1_0' }]])
  })

  it('runs a write only with the token its preview returned, once, and reads at once', async () => {
    const sql =
      'CREATE TABLE ledger (member TEXT NOT NULL, item TEXT NOT NULL, cost INTEGER NOT NULL)'

    const preview = await client().query({ botId: BOT.id, sql })
    expect(preview).toEqual({
      ran: false,
      sql,
      params: [],
      database: `textile-test-bot-${BOT.id}`,
      previewToken: expect.any(String),
      expiresAt: expect.any(String),
    })
    if (preview.ran) return
    // Not the statement it previewed.
    await expect(
      client().query({
        botId: BOT.id,
        sql: 'DROP TABLE balances',
        previewToken: preview.previewToken,
      }),
    ).rejects.toThrow('different statement')
    const token = (await client().query({ botId: BOT.id, sql })) as { previewToken: string }
    expect(
      await client().query({ botId: BOT.id, sql, previewToken: token.previewToken }),
    ).toMatchObject({
      ran: true,
    })
    await expect(
      client().query({ botId: BOT.id, sql, previewToken: token.previewToken }),
    ).rejects.toThrow('already used')
    await write(
      'CREATE TABLE balances (member TEXT PRIMARY KEY, coins INTEGER NOT NULL CHECK (coins >= 0))',
    )
    // As text, which D1's query API takes, stored as a number by the INTEGER column.
    await write('INSERT INTO balances (member, coins) VALUES (?, ?)', [MEMBER, '100'])

    expect(
      await client().query({ botId: BOT.id, sql: 'SELECT member, coins FROM balances' }),
    ).toEqual({
      ran: true,
      statements: [
        {
          rows: [{ member: MEMBER, coins: 100 }],
          rowCount: 1,
          rowsRead: expect.any(Number),
          rowsWritten: 0,
          durationMs: expect.any(Number),
          sizeAfter: expect.any(Number),
          changedDb: false,
        },
      ],
    })
    expect((await databases()).creations).toBe(1)
  })

  const buy = (item: string, member = MEMBER) =>
    request(`/workflows/${BOT.id}/shop`, { member, item, cost: 60 }).then(
      async (response) => (await response.json()) as { bought: boolean },
    )
  const ledger = async () => {
    const read = await client().query({ botId: BOT.id, sql: 'SELECT member, item FROM ledger' })
    return read.ran ? read.statements[0]?.rows : undefined
  }

  it('checks and debits a balance in one batch: of two purchases it covers once, one succeeds', async () => {
    const bought = await Promise.all([buy('sword'), buy('shield')])

    expect(bought.filter(({ bought }) => bought)).toHaveLength(1)
    // The teller, another workflow, reads what the shop wrote.
    expect(await (await request(`/workflows/${BOT.id}/teller?member=${MEMBER}`)).json()).toEqual({
      coins: 40,
    })
    expect(await ledger()).toHaveLength(1)
  })

  it('records no sale for a member with no balance', async () => {
    const before = await ledger()

    expect(await buy('crown', '999999999999999999')).toEqual({ bought: false })

    expect(await ledger()).toEqual(before)
  })

  it('previews every PRAGMA, which can change the database without `=`', async () => {
    expect(await client().query({ botId: BOT.id, sql: 'PRAGMA optimize' })).toMatchObject({
      ran: false,
      previewToken: expect.any(String),
    })
  })

  it("takes parameters only as strings, as D1's query API does", async () => {
    // As a bot host would post them if the tool's own check were bypassed.
    const posted = await post(
      { botId: BOT.id, sql: 'SELECT coins FROM balances WHERE coins > ?', params: [10] },
      DISPATCH_SECRET,
      '/database',
    )

    expect(posted.status).toBe(422)
    expect(await posted.json()).toEqual({ error: expect.stringContaining('is a string') })
    // The same value as text reads as usual.
    expect(
      await client().query({
        botId: BOT.id,
        sql: 'SELECT coins FROM balances WHERE coins > ?',
        params: ['10'],
      }),
    ).toMatchObject({ ran: true, statements: [{ rows: [{ coins: 40 }] }] })
  })

  it("keeps each bot's database its own", async () => {
    await enable('tables', TABLES, NO_GRANTS, [], { database: true, botId: OTHER_BOT })
    await enable('tables-too', TABLES, NO_GRANTS, [], { database: true, botId: OTHER_BOT })

    // Both of its workflows at once still end on one database.
    await Promise.all([deploy(OTHER_BOT, 'tables'), deploy(OTHER_BOT, 'tables-too')])

    expect((await databases()).databases.map(({ name }) => name)).toEqual([
      `textile-test-bot-${BOT.id}`,
      `textile-test-bot-${OTHER_BOT}`,
    ])
    expect(await (await request(`/workflows/${OTHER_BOT}/tables`)).json()).toBe(0)
    await expect(client().query({ botId: OTHER_BOT, sql: 'SELECT * FROM ledger' })).rejects.toThrow(
      'no such table',
    )
  })

  it("tells a workflow that didn't declare the database why it has none", async () => {
    await enable('undeclared', TELLER, NO_GRANTS)

    expect((await request(`/workflows/${BOT.id}/undeclared?member=${MEMBER}`)).status).toBe(502)

    await expect
      .poll(async () => (await recorded('undeclared'))[0]?.error)
      .toContain('Publish it with `database: true`')
  })
})

describe('scripts and publish probes on the dispatch Worker', () => {
  /** A script that posts as the bot, then tries what a script may not. */
  const SCRIPT = `
import { kv } from 'textile'

export default async ({ client }) => {
  await client.rest.post('/channels/${CHANNEL}/messages', { body: { content: 'from a script' } })
  console.log('posted as', client.user.username)
  const refused = []
  await client.rest.delete('/channels/${CHANNEL}').catch(() => refused.push('delete_channel'))
  await kv.set('count', 1).catch(() => refused.push('kv'))
  return refused
}
`
  const scriptBody = async (kind: 'script' | 'probe', source: string) => ({
    kind,
    botId: BOT.id,
    user: { id: BOT.id, username: BOT.username, discriminator: '0', avatar: null, bot: true },
    script: await compileScript(source),
    grants: { operations: ['create_message'], families: [], hosts: [] },
    timeoutMs: 10_000,
  })
  /** The short-lived user Workers still in the namespace. */
  const ephemeral = async () =>
    (
      (await (await (await worker('cloudflare')).fetch('https://api.test/__uploads')).json()) as {
        name: string
      }[]
    )
      .map(({ name }) => name)
      .filter((name) => /^(script|probe)-/.test(name))

  it('runs a script once in a user Worker of its own, under its grants, and deletes it', async () => {
    const before = (await discordCalls()).length

    const response = await post(await scriptBody('script', SCRIPT), DISPATCH_SECRET, '/scripts')

    expect(response.status).toBe(200)
    const { outcome, denied } = (await response.json()) as {
      outcome: { outcome: string; result?: unknown; logs?: string[] }
      denied: { method: string; reason: string }[]
    }
    expect(outcome).toEqual({
      outcome: 'completed',
      result: ['delete_channel', 'kv'],
      logs: [`posted as ${BOT.username}`],
    })
    // Discord only heard the granted call, with the bot's stored token.
    expect((await discordCalls()).slice(before)).toEqual([
      expect.objectContaining({ method: 'POST', authorization: `Bot ${TOKEN}` }),
    ])
    // Its agent hears which calls were refused, as on a bot host: KV belongs to workflows.
    expect(denied).toEqual([
      expect.objectContaining({
        method: 'DELETE',
        reason: expect.stringContaining('delete_channel'),
      }),
      expect.objectContaining({ method: 'PUT', reason: 'KV is available to workflows only.' }),
    ])
    await expect.poll(ephemeral).toEqual([])
  })

  it('runs a script whose upload takes a moment to reach the namespace', async () => {
    await uploadsArriveAfter(400)
    try {
      const response = await post(await scriptBody('script', SCRIPT), DISPATCH_SECRET, '/scripts')

      expect(await response.json()).toMatchObject({ outcome: { outcome: 'completed' } })
    } finally {
      await uploadsArriveAfter(0)
    }
    await expect.poll(ephemeral).toEqual([])
  })

  it('probes a workflow as publishing does, calling nothing, and deletes the probe', async () => {
    const before = (await discordCalls()).length

    const response = await post(await scriptBody('probe', LISTENER), DISPATCH_SECRET, '/scripts')

    const { outcome } = (await response.json()) as {
      outcome: { outcome: string; result?: Record<string, unknown> }
    }
    expect(outcome).toMatchObject({
      outcome: 'completed',
      result: {
        events: expect.arrayContaining(['messageCreate', 'interactionCreate', 'schedule']),
        schedules: ['0 0 1 1 *'],
        route: false,
      },
    })
    expect((await discordCalls()).slice(before)).toEqual([])
    await expect.poll(ephemeral).toEqual([])
  })

  it('keeps a timed-out script from calling Discord while its user Worker is still up', async () => {
    const LATE = `
export default async ({ client }) => {
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  await client.rest.post('/channels/${CHANNEL}/messages', { body: { content: 'too late' } })
}
`
    // Its deletion is slow, so its user Worker is still up when it tries.
    await (await worker('cloudflare')).fetch('https://api.test/__delay?delete=4000', {
      method: 'PUT',
    })
    const before = (await discordCalls()).length
    try {
      const response = await post(
        { ...(await scriptBody('script', LATE)), timeoutMs: 1_000 },
        DISPATCH_SECRET,
        '/scripts',
      )
      expect(((await response.json()) as { outcome: { outcome: string } }).outcome).toEqual({
        outcome: 'timed_out',
        timeoutMs: 1_000,
      })
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    } finally {
      await (await worker('cloudflare')).fetch('https://api.test/__delay?delete=0', {
        method: 'PUT',
      })
    }

    expect((await discordCalls()).slice(before)).toEqual([])
  })

  it('drops a write still queued behind the rate limit when the script times out', async () => {
    const QUEUED = `
export default async ({ client }) => {
  for (const content of ['first', 'second', 'queued']) {
    await client.rest.post('/channels/${CHANNEL}/messages', { body: { content } })
  }
}
`
    const [cloudflare, discord] = [await worker('cloudflare'), await worker('discord')]
    // Each message exhausts its bucket for 3s. \`@discordjs/rest\` learns the bucket from the
    // first, so the second goes out and the third waits past the 1s deadline, while the slow
    // deletion keeps its user Worker up.
    await discord.fetch('https://calls.test/limit?seconds=3', { method: 'PUT' })
    await cloudflare.fetch('https://api.test/__delay?delete=5000', { method: 'PUT' })
    const before = (await discordCalls()).length
    try {
      const response = await post(
        { ...(await scriptBody('script', QUEUED)), timeoutMs: 1_000 },
        DISPATCH_SECRET,
        '/scripts',
      )
      expect(((await response.json()) as { outcome: { outcome: string } }).outcome).toEqual({
        outcome: 'timed_out',
        timeoutMs: 1_000,
      })
      await new Promise((resolve) => setTimeout(resolve, 3_500))
    } finally {
      await discord.fetch('https://calls.test/limit?seconds=0', { method: 'PUT' })
      await cloudflare.fetch('https://api.test/__delay?delete=0', { method: 'PUT' })
    }

    expect(
      (await discordCalls()).slice(before).map(({ body }) => JSON.parse(body).content),
    ).toEqual(['first', 'second'])
  })

  it('acts as no other token while storage lacks the one its agent call was checked with', async () => {
    const before = (await discordCalls()).length

    // Central recorded the agent's new token, but storage doesn't hold it yet.
    await post(
      { ...(await scriptBody('script', SCRIPT)), tokenMark: tokenMark('not-stored-yet') },
      DISPATCH_SECRET,
      '/scripts',
    )

    expect((await discordCalls()).slice(before)).toEqual([])
  })

  // Last: it leaves the bot with a new token.
  it('acts with the token its agent call stored, even after the broker cached an older one', async () => {
    const rotated = 'rotated-bot-token'
    // The broker has acted with the old token, so it holds it.
    await post(await scriptBody('script', SCRIPT), DISPATCH_SECRET, '/scripts')
    // The agent's call with a reset token stores it before the script is sent, as the relay does.
    await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(BOT.id, rotated)
    const before = (await discordCalls()).length

    const response = await post(
      { ...(await scriptBody('script', SCRIPT)), tokenMark: tokenMark(rotated) },
      DISPATCH_SECRET,
      '/scripts',
    )

    expect(((await response.json()) as { outcome: { outcome: string } }).outcome).toMatchObject({
      outcome: 'completed',
    })
    expect((await discordCalls()).slice(before)).toEqual([
      expect.objectContaining({ method: 'POST', authorization: `Bot ${rotated}` }),
    ])
  })
})

/** A workflow whose Activity says who signed in, and keeps each player's score in the bot's database. */
const BOARD = `
import { db } from 'textile'

export default {
  async fetch(request) {
    const user = request.headers.get('x-textile-discord-user-id')
    if (new URL(request.url).pathname.endsWith('/api/whoami')) {
      return Response.json({ user, authorization: request.headers.get('authorization') })
    }
    await db.prepare('CREATE TABLE IF NOT EXISTS scores (player TEXT PRIMARY KEY, score INTEGER NOT NULL)').run()
    if (request.method === 'POST') {
      const { score } = await request.json()
      await db
        .prepare('INSERT INTO scores (player, score) VALUES (?, ?) ON CONFLICT (player) DO UPDATE SET score = excluded.score')
        .bind(user, score)
        .run()
    }
    return Response.json(await db.prepare('SELECT player, score FROM scores WHERE player = ?').bind(user).first())
  },
}
`
const INDEX_HTML =
  '<!doctype html><title>Board</title><script type="module" src="main.js"></script>'
const MAIN_JS = 'console.log("board")'
/** A page in a directory of its own, whose script is beside it. */
const HELP_HTML = '<!doctype html><title>Help</title><script type="module" src="main.js"></script>'
const HELP_JS = 'console.log("help")'
/** A page of its own, served at `/guide`. */
const GUIDE_HTML = '<!doctype html><title>Guide</title>'
const BOARD_FILES: ReadonlyArray<ActivityFile> = [
  { path: '/index.html', contentType: 'text/html; charset=utf-8', base64: btoa(INDEX_HTML) },
  { path: '/main.js', contentType: 'text/javascript; charset=utf-8', base64: btoa(MAIN_JS) },
  { path: '/help/index.html', contentType: 'text/html; charset=utf-8', base64: btoa(HELP_HTML) },
  { path: '/help/main.js', contentType: 'text/javascript; charset=utf-8', base64: btoa(HELP_JS) },
  { path: '/guide.html', contentType: 'text/html; charset=utf-8', base64: btoa(GUIDE_HTML) },
]
const CLIENT_SECRET = 'oauth-client-secret-value'
const PLAYER = '567890123456789012'

describe('Discord Activities', () => {
  const activity = (path: string, init: RequestInit = {}) =>
    worker('dispatch').then((dispatch) =>
      dispatch.fetch(`${ACTIVITIES}/${BOT.id}/board${path}`, init),
    )
  /** An Activity API call as the client makes it, signed in with `token`. */
  const api = (path: string, token: string, init: RequestInit = {}) =>
    activity(`/api/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...init.headers },
    })

  beforeAll(async () => {
    await createSecretVault(VAULT_KEY, storage, { derivedKeys: true }).set(
      BOT.id,
      'DISCORD_CLIENT_SECRET',
      CLIENT_SECRET,
    )
    await enable('board', BOARD, NO_GRANTS, [], { database: true, activity: BOARD_FILES })
  })

  it('answers an entry point command with LAUNCH_ACTIVITY', async () => {
    const launcher = `
      import { Client, Events } from 'discord.js'
      const client = new Client({ intents: [] })
      client.on(Events.InteractionCreate, async (interaction) => {
        if (interaction.isPrimaryEntryPointCommand()) await interaction.launchActivity()
      })
    `
    const { workflowId, revision } = await enable('launcher', launcher, LISTENER_GRANTS)
    const before = (await discordCalls()).length
    const entryPoint = {
      ...slashCommand,
      d: { ...slashCommand.d, data: { id: '900000000000000005', name: 'launch', type: 4 } },
    }

    const response = await post({
      botId: BOT.id,
      workflowId,
      revision,
      user: { id: BOT.id, username: BOT.username, discriminator: '0', avatar: null, bot: true },
      input: { event: entryPoint },
      receivedAt: Date.now(),
    })

    expect(await response.json()).toEqual({ outcome: 'completed' })
    expect((await discordCalls()).slice(before)).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: expect.stringContaining(
          `/interactions/900000000000000003/${INTERACTION_TOKEN}/callback`,
        ),
        body: JSON.stringify({ type: 12 }),
      }),
    ])
  })

  it("serves the Activity's files at its path on the Activity host, and nowhere else", async () => {
    const index = await activity('/')
    const script = await activity('/main.js')

    expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await index.text()).toBe(INDEX_HTML)
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await script.text()).toBe(MAIN_JS)
    // Never on the platform's own origin, where Textile's sessions live.
    expect((await (await worker('dispatch')).fetch(`${ORIGIN}/${BOT.id}/board/`)).status).toBe(404)
  })

  it("trades the client's code for an access token with the client secret", async () => {
    const before = (await discordCalls()).length

    const response = await activity('/api/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: `code-${PLAYER}` }),
    })

    expect(await response.json()).toEqual({
      access_token: `access-${PLAYER}`,
      token_type: 'Bearer',
      expires_in: 604800,
      scope: 'identify',
    })
    const [exchange] = (await discordCalls()).slice(before)
    expect(exchange?.url).toBe('https://discord.com/api/v10/oauth2/token')
    expect(Object.fromEntries(new URLSearchParams(exchange?.body))).toEqual({
      client_id: BOT.id,
      client_secret: CLIENT_SECRET,
      grant_type: 'authorization_code',
      code: `code-${PLAYER}`,
    })
  })

  it('says which secret to set when the bot has no client secret', async () => {
    await enable('board', BOARD, NO_GRANTS, [], { botId: OTHER_BOT, activity: BOARD_FILES })

    const response = await (await worker('dispatch')).fetch(
      `${ACTIVITIES}/${OTHER_BOT}/board/api/token`,
      { method: 'POST', body: JSON.stringify({ code: `code-${PLAYER}` }) },
    )

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'client_secret_missing',
      message: expect.stringContaining('DISCORD_CLIENT_SECRET'),
    })
  })

  it('runs nothing for a request without a valid access token', async () => {
    const runs = (await recorded('board')).length

    const refused = await Promise.all([
      activity('/api/whoami'),
      activity('/api/whoami', { headers: { 'x-textile-discord-user-id': PLAYER } }),
      api('whoami', 'access-not-a-user'),
      // Issued to another application, for a user who never opened this one.
      api('whoami', `foreign-${PLAYER}`),
    ])

    expect(refused.map(({ status }) => status)).toEqual([401, 401, 401, 401])
    expect(await recorded('board')).toHaveLength(runs)
  })

  it("hands the route the verified user, never a caller's claim or the token", async () => {
    const forged = { 'x-textile-discord-user-id': HUMAN }

    const signedIn = await api('whoami', `access-${PLAYER}`, { headers: forged })
    const publicRoute = await (await worker('dispatch')).fetch(
      `${ORIGIN}/workflows/${BOT.id}/board/api/whoami`,
      { headers: forged },
    )

    expect(await signedIn.json()).toEqual({ user: PLAYER, authorization: null })
    expect(await publicRoute.json()).toEqual({ user: null, authorization: null })
  })

  it("reads and writes the bot's database as the signed-in user", async () => {
    const post = (token: string, score: number) =>
      api('score', token, { method: 'POST', body: JSON.stringify({ score }) })

    await post(`access-${PLAYER}`, 7)
    await post(`access-${HUMAN}`, 3)

    expect(await (await api('score', `access-${PLAYER}`)).json()).toEqual({
      player: PLAYER,
      score: 7,
    })
    // An agent reading the bot's database sees both players' rows.
    const read = await remoteDispatch({ url: dispatchUrl.href, secret: DISPATCH_SECRET }).query({
      botId: BOT.id,
      sql: 'SELECT player, score FROM scores ORDER BY player',
    })
    expect(read).toMatchObject({
      ran: true,
      statements: [
        {
          rows: [
            { player: HUMAN, score: 3 },
            { player: PLAYER, score: 7 },
          ],
        },
      ],
    })
  })

  it('sends the bare Activity root to its directory, keeping the query', async () => {
    const bare = `${ACTIVITIES}/${BOT.id}/board?frame_id=frame&instance_id=one`

    const response = await (await worker('dispatch')).fetch(bare, { redirect: 'manual' })

    expect(response.status).toBe(308)
    expect(new URL(response.headers.get('location') ?? '', bare).href).toBe(
      `${ACTIVITIES}/${BOT.id}/board/?frame_id=frame&instance_id=one`,
    )
  })

  it("lands a directory's page where its relative script resolves to the script", async () => {
    const dispatch = await worker('dispatch')
    const asked = `${ACTIVITIES}/${BOT.id}/board/help?tab=faq`

    const redirected = await dispatch.fetch(asked, { redirect: 'manual' })
    const landed = new URL(redirected.headers.get('location') ?? '', asked)
    const page = await dispatch.fetch(landed.href)
    const script = await dispatch.fetch(new URL('main.js', landed).href)

    expect(landed.href).toBe(`${ACTIVITIES}/${BOT.id}/board/help/?tab=faq`)
    expect(await page.text()).toBe(HELP_HTML)
    expect(await script.text()).toBe(HELP_JS)
  })

  it("sends a page's slashed path to the page, relative, so it lands right through Discord's proxy too", async () => {
    const dispatch = await worker('dispatch')
    const asked = `${ACTIVITIES}/${BOT.id}/board/guide/?step=2`
    // The same request through Discord's proxy, which serves the Activity at its own root.
    const proxied = `https://${BOT.id}.discordsays.com/guide/?step=2`

    const redirected = await dispatch.fetch(asked, { redirect: 'manual' })
    const location = redirected.headers.get('location') ?? ''
    const landed = new URL(location, asked)

    expect(location).toBe('../guide?step=2')
    expect(landed.href).toBe(`${ACTIVITIES}/${BOT.id}/board/guide?step=2`)
    expect(new URL(location, proxied).href).toBe(`https://${BOT.id}.discordsays.com/guide?step=2`)
    expect(await (await dispatch.fetch(landed.href)).text()).toBe(GUIDE_HTML)
  })

  it("gives no workflow the Activity's client secret, even one published declaring it", async () => {
    const reader = `
      import { secrets } from 'textile'
      export default {
        async fetch() {
          return new Response(await secrets.get('DISCORD_CLIENT_SECRET').catch((error) => error.message))
        },
      }
    `
    // Stored as publishing did before the name was reserved.
    await enable('old-reader', reader, NO_GRANTS, ['DISCORD_CLIENT_SECRET'])

    const read = await (await request(`/workflows/${BOT.id}/old-reader`)).text()

    expect(read).not.toContain(CLIENT_SECRET)
    expect(read).toContain('reserved')
  })

  /** The token checks fake Discord received with tokens starting `prefix`. */
  const checks = async (prefix: string) =>
    (await discordCalls()).filter(
      ({ url, authorization }) =>
        url.endsWith('/oauth2/@me') && authorization?.startsWith(`Bearer ${prefix}`),
    )

  it('asks Discord about a refused token once, not on each request', async () => {
    const first = await api('whoami', 'refused-token')
    const again = await api('whoami', 'refused-token')

    expect([first.status, again.status]).toEqual([401, 401])
    expect(await checks('refused-token')).toHaveLength(1)
  })

  it('answers 503 with Retry-After while Discord rate-limits the checks, not 401', async () => {
    const limitedBot = '678901234567890123'
    await enable('board', BOARD, NO_GRANTS, [], { botId: limitedBot, activity: BOARD_FILES })
    const check = async (token: string) =>
      (await worker('dispatch')).fetch(`${ACTIVITIES}/${limitedBot}/board/api/whoami`, {
        headers: { authorization: `Bearer ${token}` },
      })

    const limited = await check('limited')
    const asked = (await discordCalls()).length
    // Backing off, it asks Discord nothing, even about a token it would accept.
    const meanwhile = await check(`access-${PLAYER}`)

    expect([limited.status, limited.headers.get('retry-after')]).toEqual([503, '3'])
    expect([meanwhile.status, meanwhile.headers.get('retry-after')]).toEqual([503, '3'])
    expect((await discordCalls()).length).toBe(asked)
  })

  it("stops asking Discord about one caller's bad tokens, and still signs everyone else in", async () => {
    const junkBot = '789012345678901235'
    await enable('board', BOARD, NO_GRANTS, [], { botId: junkBot, activity: BOARD_FILES })
    const check = async (token: string, caller: string) =>
      (await worker('dispatch')).fetch(`${ACTIVITIES}/${junkBot}/board/api/whoami`, {
        headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': caller },
      })

    const junk = await Promise.all(
      Array.from({ length: 2 * REFUSED_PER_CALLER }, (_, index) =>
        check(`junk-${index}`, '192.0.2.50'),
      ),
    )
    const [again, other] = [
      await check('junk-again', '192.0.2.50'),
      await check('junk-other', '192.0.2.51'),
    ]

    expect(junk.map(({ status }) => status)).toContain(503)
    expect((await checks('junk-')).length).toBeLessThanOrEqual(REFUSED_PER_CALLER + 1)
    expect(again.status).toBe(503)
    // Another caller is still asked about, here with a token Discord refuses.
    expect(other.status).toBe(401)
  })

  it("bounds a burst of bad tokens to the bot's budget of Discord calls", async () => {
    const burstBot = '789012345678901234'
    await enable('board', BOARD, NO_GRANTS, [], { botId: burstBot, activity: BOARD_FILES })
    const burst = OAUTH_CALLS_PER_MINUTE + 20
    const statuses: number[] = []

    for (let sent = 0; sent < burst; sent += 20) {
      const answers = await Promise.all(
        Array.from({ length: 20 }, async (_, index) =>
          (await worker('dispatch')).fetch(`${ACTIVITIES}/${burstBot}/board/api/whoami`, {
            // Each from a caller of its own, so only the bot's budget holds them back.
            headers: {
              authorization: `Bearer burst-${sent + index}`,
              'cf-connecting-ip': `203.0.113.${sent + index}`,
            },
          }),
        ),
      )
      statuses.push(...answers.map(({ status }) => status))
    }

    expect((await checks('burst-')).length).toBeLessThanOrEqual(OAUTH_CALLS_PER_MINUTE)
    expect(statuses.filter((status) => status === 503).length).toBeGreaterThanOrEqual(20)
    expect(new Set(statuses)).toEqual(new Set([401, 503]))
  })
})

describe('a revision and the terms it was published with', () => {
  const SEALED_VALUE = 'whsec_sealed-value'
  const READER = `
    import { Client } from 'discord.js'
    import { secrets } from 'textile'

    const client = new Client({ intents: [] })
    export default {
      async fetch() {
        const seen = [await secrets.get('SEALED_KEY').then(() => 'secret', () => 'no secret')]
        await client.rest.post('/channels/${CHANNEL}/messages', { body: { content: 'hi' } })
          .then(() => seen.push('posted'), () => seen.push('refused'))
        return new Response(seen.join(', '))
      },
    }
  `
  const route = (name: string, by = 'dispatch') =>
    worker(by).then((dispatch) => dispatch.fetch(`${ORIGIN}/workflows/${BOT.id}/${name}`))
  /** Change a column of workflow `name`'s only revision in storage's database. */
  const change = (name: string, column: string, value: string | null) =>
    server.sql(
      `UPDATE workflow_revisions SET ${column} = ${value === null ? 'NULL' : '?'}
       WHERE workflow_id = (SELECT id FROM workflows WHERE name = ? AND bot_id = ?)`,
      ...(value === null ? [] : [value]),
      name,
      BOT.id,
    )

  beforeAll(() =>
    createSecretVault(VAULT_KEY, storage, { derivedKeys: true }).set(
      BOT.id,
      'SEALED_KEY',
      SEALED_VALUE,
    ),
  )

  it('does what it was published to do, whatever storage says of it later', async () => {
    await enable('sealed-modest', READER, NO_GRANTS)
    await change('sealed-modest', 'grants', JSON.stringify({ ...NO_GRANTS, families: ['message'] }))
    await change('sealed-modest', 'secrets', JSON.stringify(['SEALED_KEY']))

    expect(await (await route('sealed-modest')).text()).toBe('no secret, refused')
  })

  it('records a run without the secrets it was published to read, whatever storage lists', async () => {
    // The runtime itself redacts console lines of what the run read by then. The record's own
    // redaction is all there is for a line printed before that, and for what the run throws.
    const source = `
      import { secrets } from 'textile'
      export default {
        async fetch() {
          console.log('has ${SEALED_VALUE}')
          throw new Error('leaked ' + (await secrets.get('SEALED_KEY')))
        },
      }
    `
    await enable('sealed-logger', source, NO_GRANTS, ['SEALED_KEY'])
    await change('sealed-logger', 'secrets', '[]')

    expect((await route('sealed-logger')).status).toBe(502)
    await expect
      .poll(() => recorded('sealed-logger'))
      .toEqual([{ outcome: 'threw', error: 'Error: leaked [redacted]', logs: ['has [redacted]'] }])
  })

  it.each([
    [
      'code changed since',
      'sealed-code',
      () =>
        server.sql(
          "UPDATE workflow_bundle_parts SET data = data || '\n// changed' WHERE workflow_id = (SELECT id FROM workflows WHERE name = 'sealed-code')",
        ),
      "The code of revision 1 of workflow sealed-code isn't as it was published.",
    ],
    [
      'the seal of another workflow',
      'sealed-swap',
      async () => {
        const { workflowId } = await enable('sealed-donor', READER, NO_GRANTS)
        const [donor] = await server.sql(
          'SELECT seal FROM workflow_revisions WHERE workflow_id = ?',
          workflowId,
        )
        await change('sealed-swap', 'seal', String(donor?.seal))
      },
      "Revision 1 of workflow sealed-swap isn't as it was published.",
    ],
    [
      'no seal',
      'sealed-none',
      () => change('sealed-none', 'seal', null),
      'Revision 1 of workflow sealed-none was published before Textile sealed revisions.',
    ],
  ])('neither runs nor is uploaded with %s, and says why', async (_, name, alter, reason) => {
    const { workflowId, revision } = await enable(name, READER, NO_GRANTS)
    await alter()

    const deployed = await post(
      { botId: BOT.id, workflowId, name, revision },
      DISPATCH_SECRET,
      '/deploy',
    )
    const ran = await route(name)

    expect([deployed.status, ran.status]).toEqual([502, 502])
    expect(await deployed.text()).toContain(reason)
    await expect
      .poll(() => recorded(name))
      .toMatchObject([{ outcome: 'crashed', error: expect.stringContaining(reason) }])
  })

  it('still runs without a seal until every revision has one', async () => {
    await enable('not-sealed-yet', READER, NO_GRANTS, [], { sealed: false })

    expect((await route('not-sealed-yet', 'dispatch-before-seals')).status).toBe(200)
    expect((await route('not-sealed-yet')).status).toBe(502)
  })
})

describe('deploying and retiring user Workers', () => {
  /** `RETIRE_GRACE_MS` in apps/dispatch/src/deploy.ts. */
  const RETIRE_GRACE_MS = 5 * 60 * 1000
  const MINUTE_MS = 60 * 1000

  const cloudflare = async (path: string, init?: RequestInit) =>
    (await worker('cloudflare')).fetch(`https://api.test${path}`, init)
  const names = async () =>
    ((await (await cloudflare('/__uploads')).json()) as { name: string }[]).map(({ name }) => name)
  /** The user Workers of `workflowId`, by the hex their names carry. */
  const workersOf = async (workflowId: string) =>
    (await names()).filter((name) => name.startsWith(`wf-${workflowId.replaceAll('-', '')}-`))
  const deploy = ({ workflowId, name, revision }: Awaited<ReturnType<typeof enable>>) =>
    post({ botId: BOT.id, workflowId, name, revision }, DISPATCH_SECRET, '/deploy')
  const retire = (body: { workflowId: string; revision?: number }) =>
    post({ botId: BOT.id, ...body }, DISPATCH_SECRET, '/retire')
  /** Fire the cron trigger as if at `at`. */
  const cron = async (at: number) =>
    (await worker('dispatch')).scheduled({ cron: '* * * * *', scheduledTime: new Date(at) })

  it('uploads a revision that is not enabled yet, which runs nothing until it is', async () => {
    const published = await storage.publishWorkflow({
      botId: BOT.id,
      name: 'about-to-run',
      source: LISTENER,
      bundle: await compileScript(LISTENER),
      packages: [],
      grants: LISTENER_GRANTS,
      events: [],
      intents: 0,
      route: true,
      schedules: [],
      actorId: HUMAN,
    })
    await seal(published)

    expect((await deploy(published)).status).toBe(204)

    expect(await workersOf(published.workflowId)).toEqual([
      expect.stringMatching(new RegExp(`-${published.revision}-[0-9a-f]{10}$`)),
    ])
    const { workflowId, revision } = published
    const run = { botId: BOT.id, workflowId, revision, user: BOT, input: { tick: { cron: '' } } }
    expect((await post({ ...run, receivedAt: Date.now() })).status).toBe(409)
  })

  it("answers a failed upload with Cloudflare's reason", async () => {
    const enabled = await enable('fails-to-upload', LISTENER, LISTENER_GRANTS)
    await cloudflare('/__fail-uploads?reason=Script%20startup%20exceeded%20CPU%20limit.', {
      method: 'PUT',
    })
    try {
      const response = await deploy(enabled)

      expect(response.status).toBe(502)
      expect(await response.text()).toContain('Script startup exceeded CPU limit.')
    } finally {
      await cloudflare('/__fail-uploads?reason=', { method: 'PUT' })
    }
  })

  it("deletes a disabled workflow's user Workers at once, and no other workflow's", async () => {
    const disabled = await enable('retired-at-once', LISTENER, LISTENER_GRANTS)
    const kept = await enable('kept-running', LISTENER, LISTENER_GRANTS)
    await deploy(disabled)
    await deploy(kept)
    await storage.setEnabledRevision(BOT.id, disabled.name, null, HUMAN, new Date())

    expect((await retire({ workflowId: disabled.workflowId })).status).toBe(204)

    expect(await workersOf(disabled.workflowId)).toEqual([])
    expect(await workersOf(kept.workflowId)).toHaveLength(1)
  })

  it(`deletes a replaced revision's user Worker ${RETIRE_GRACE_MS / MINUTE_MS} minutes after it was replaced`, async () => {
    const first = await enable('replaced', LISTENER, LISTENER_GRANTS)
    await deploy(first)
    const second = await enable('replaced', LISTENER, LISTENER_GRANTS)
    await deploy(second)
    const before = Date.now()
    await retire({ workflowId: first.workflowId, revision: first.revision })
    const after = Date.now()

    await cron(before + RETIRE_GRACE_MS - 1)
    expect(await workersOf(first.workflowId)).toHaveLength(2)
    // The minute it was replaced in ends by `after`'s, so one of these is past it by the grace.
    await cron(after + RETIRE_GRACE_MS)
    await cron(after + RETIRE_GRACE_MS + MINUTE_MS)

    expect(await workersOf(first.workflowId)).toEqual([
      expect.stringMatching(new RegExp(`-${second.revision}-[0-9a-f]{10}$`)),
    ])
  })
})

describe('the hourly sweep of user Workers', () => {
  const HOUR_MS = 60 * 60 * 1000
  /** `DELETIONS_PER_SWEEP` in apps/dispatch/src/events.ts. */
  const DELETIONS_PER_SWEEP = 25
  const OLD_RUNTIME = '0000000000'

  const cloudflare = async (path: string, init?: RequestInit) =>
    (await worker('cloudflare')).fetch(`https://api.test${path}`, init)
  const names = async () =>
    ((await (await cloudflare('/__uploads')).json()) as { name: string }[]).map(({ name }) => name)
  const deletions = async () => (await (await cloudflare('/__deleted')).json()) as string[]
  /** The hex a workflow's user Workers are named by. */
  const hex = ({ workflowId }: { workflowId: string }) => workflowId.replaceAll('-', '')
  /** Upload a bare user Worker `name`, as an earlier release left one. */
  const upload = async (name: string) => {
    const form = new FormData()
    form.set('metadata', JSON.stringify({ main_module: 'entry.js', tags: [], bindings: [] }))
    // Encoded here: Miniflare's proxy takes a body's bytes, not Node's FormData.
    const multipart = new Response(form)
    await cloudflare(
      `/client/v4/accounts/account/workers/dispatch/namespaces/textile-test/scripts/${name}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${NAMESPACE_TOKEN}`,
          'content-type': multipart.headers.get('content-type') ?? '',
        },
        body: await multipart.arrayBuffer(),
      },
    )
  }
  /** Date every upload so far two hours back. */
  const ageUploads = () => cloudflare(`/__backdate?ms=${2 * HOUR_MS}`, { method: 'PUT' })
  /** Fire the cron trigger `past` the start of this hour, and the names it deleted. */
  const cron = async (past = 0) => {
    const before = (await deletions()).length
    const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS
    await (await worker('dispatch')).scheduled({
      cron: '* * * * *',
      scheduledTime: new Date(hour + past),
    })
    return (await deletions()).slice(before)
  }

  it('forgets agents whose sign-in lapsed, on the hour', async () => {
    for (const id of ['lapsed', 'current'])
      await storage.createClientGrant({ id, userId: HUMAN, clientId: 'client', clientName: id })
    await server.sql(
      "UPDATE client_grants SET created_at = ? WHERE id = 'lapsed'",
      Date.now() - 32 * 24 * HOUR_MS,
    )
    await cron()
    expect(await server.sql('SELECT id FROM client_grants')).toEqual([{ id: 'current' }])
  })

  it("deletes a deleted or disabled workflow's user Workers, an earlier revision's, and an earlier runtime's, keeping the enabled one and a fresh upload", async () => {
    const deleted = await enable('swept-deleted', LISTENER, LISTENER_GRANTS)
    const disabled = await enable('swept-disabled', LISTENER, LISTENER_GRANTS)
    const kept = await enable('swept-kept', LISTENER, LISTENER_GRANTS)
    // Off the hour, the cron trigger uploads enabled revisions and sweeps nothing.
    await cron(HOUR_MS / 2)
    await enable('swept-kept', LISTENER, LISTENER_GRANTS)
    await cron(HOUR_MS / 2)
    const running = (await names()).filter((name) => name.startsWith(`wf-${hex(kept)}-2-`))
    expect(running).toHaveLength(1)
    await storage.deleteWorkflow(BOT.id, 'swept-deleted', HUMAN)
    await storage.setEnabledRevision(BOT.id, 'swept-disabled', null, HUMAN, new Date())
    await upload(`wf-${hex(kept)}-2-${OLD_RUNTIME}`)
    await ageUploads()
    const fresh = `wf-${'f'.repeat(32)}-1-${OLD_RUNTIME}`
    await upload(fresh)

    // Each sweep deletes a bounded share, so run them until one deletes nothing.
    while ((await cron()).length > 0) {}

    const ours = (await names()).filter(
      (name) => name === fresh || [deleted, disabled, kept].some((it) => name.includes(hex(it))),
    )
    expect(ours.sort()).toEqual([...running, fresh].sort())
  })

  it(`deletes at most ${DELETIONS_PER_SWEEP} user Workers a sweep, and the rest on the next`, async () => {
    const backlog = Array.from(
      { length: DELETIONS_PER_SWEEP + 1 },
      (_, index) => `wf-${String(index).padStart(32, '0')}-1-${OLD_RUNTIME}`,
    )
    for (const name of backlog) await upload(name)
    await ageUploads()

    expect(await cron()).toHaveLength(DELETIONS_PER_SWEEP)
    await cron()
    expect((await names()).filter((name) => backlog.includes(name))).toEqual([])
  })

  it(`reaches past ${DELETIONS_PER_SWEEP} user Workers whose deletion keeps failing, on later sweeps`, async () => {
    const failingPrefix = `wf-${'e'.repeat(30)}`
    const failing = Array.from(
      { length: DELETIONS_PER_SWEEP },
      (_, index) => `${failingPrefix}${String(index).padStart(2, '0')}-1-${OLD_RUNTIME}`,
    )
    const deletable = `wf-${'d'.repeat(32)}-1-${OLD_RUNTIME}`
    for (const name of [...failing, deletable]) await upload(name)
    await ageUploads()
    await cloudflare(`/__fail-deletes?prefix=${failingPrefix}`, { method: 'PUT' })

    try {
      for (let hour = 0; hour < 3; hour += 1) await cron(hour * HOUR_MS)
    } finally {
      await cloudflare('/__fail-deletes?prefix=', { method: 'PUT' })
    }

    expect(await names()).not.toContain(deletable)
  })
})

/**
 * The statuses of one request to `url` from each of `callers`, all at once. A caller is an address,
 * or the zone of a Worker, which Cloudflare gives the address all Workers share.
 */
const flood = async (url: string, callers: ReadonlyArray<string>) => {
  const dispatch = await worker('dispatch')
  const answers = await Promise.all(
    callers.map((caller) =>
      dispatch.fetch(url, {
        headers: caller.startsWith('zone:')
          ? { 'cf-connecting-ip': '2a06:98c0:3600::103', 'cf-worker': caller.slice('zone:'.length) }
          : { 'cf-connecting-ip': caller },
      }),
    ),
  )
  return new Set(answers.map(({ status }) => status))
}
const times = (count: number, caller: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => caller(index))

// Last, with the next, since they spend the limits every public request here shares.
describe('a flood of requests to the Activity host', () => {
  const absent = `${ACTIVITIES}/${BOT.id}/absent/`

  it("is turned away from one caller, but not from Discord's proxy, and from everyone past the total", async () => {
    // Twice a limit and one more, so a flood that straddles two periods still passes it in one.
    const one = await flood(
      absent,
      times(2 * CALLER_LIMIT + 1, () => '192.0.2.10'),
    )
    // Many people at once, behind the one address all Workers share.
    const players = await flood(
      absent,
      times(CALLER_LIMIT + 1, () => 'zone:discordsays.com'),
    )
    const many = await flood(
      absent,
      times(2 * ACTIVITY_LIMIT + 1, (index) => `10.1.${index >> 8}.${index & 255}`),
    )

    expect(one).toEqual(new Set([404, 429]))
    expect(players).toEqual(new Set([404]))
    expect(many).toContain(503)
    expect(many).not.toContain(429)
  })
})

describe('a flood of webhook requests', () => {
  const absent = `${ORIGIN}/workflows/${BOT.id}/absent`

  it('counts an IPv6 network, and a zone of Workers, as one caller each', async () => {
    const network = await flood(
      absent,
      times(2 * CALLER_LIMIT + 1, (index) => `2001:db8:0:1::${index.toString(16)}`),
    )
    const workers = await flood(
      absent,
      times(2 * CALLER_LIMIT + 1, () => 'zone:example.com'),
    )
    const others = await flood(absent, ['2001:db8:0:2::1', 'zone:example.org'])

    expect(network).toContain(429)
    expect(workers).toContain(429)
    expect(others).not.toContain(429)
  })

  it('is turned away from one caller while others are served, and from everyone past the total', async () => {
    // The flood above spent the total, which starts over with the next period.
    await new Promise((resolve) => setTimeout(resolve, 10_000 - (Date.now() % 10_000)))
    const one = await flood(
      absent,
      times(2 * CALLER_LIMIT + 1, () => '192.0.2.1'),
    )
    const other = await flood(absent, ['192.0.2.2'])
    const many = await flood(
      absent,
      times(2 * TOTAL_LIMIT + 1, (index) => `198.51.100.${index}`),
    )

    expect(one).toEqual(new Set([404, 429]))
    expect(other).toEqual(new Set([404]))
    expect(many).toContain(503)
    expect(many).not.toContain(429)
  })
})
