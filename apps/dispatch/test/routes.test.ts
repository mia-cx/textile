import { execFile } from 'node:child_process'
import { mkdtemp, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createSecretVault, createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import { prepareScript } from '@textile/isolate'
import { makeBroker, withSecrets } from '@textile/isolate/cloud'
import type { Storage, WorkflowGrants } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Effect } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fakeCloudflare, fakeDiscord, NAMESPACE_TOKEN } from './fakes.ts'

/**
 * Inbound routes end to end without Cloudflare: the dispatch Worker and the broker as wrangler
 * bundles them for staging, the storage Worker, and stand-ins for Cloudflare's API and dispatch
 * namespace (Worker Loader) and for Discord, all in workerd.
 */
const BOT = { id: '345678901234567890', username: 'Textile Test' }
const TOKEN = 'private-bot-token'
const VAULT_KEY = Buffer.alloc(32, 7)
const HUMAN = '234567890123456789'
const CHANNEL = '123456789012345678'
const COMPATIBILITY_DATE = '2026-10-01'
const ORIGIN = 'https://staging.textile.test'

const run = promisify(execFile)

/**
 * The modules of the Worker in `app` as `wrangler deploy --env staging` would upload them: its
 * bundle, and the text modules it imports.
 */
const bundle = async (app: string) => {
  const cwd = new URL(`../../${app}/`, import.meta.url).pathname
  const outdir = await mkdtemp(join(tmpdir(), `textile-${app}-`))
  await run(
    join(cwd, 'node_modules/.bin/wrangler'),
    ['deploy', '--dry-run', '--env', 'staging', '--outdir', outdir],
    { cwd },
  )
  const texts = (await readdir(outdir)).filter((file) => file.endsWith('.txt'))
  return {
    modulesRoot: outdir,
    modules: [
      { type: 'ESModule' as const, path: join(outdir, 'index.js') },
      ...texts.map((file) => ({ type: 'Text' as const, path: join(outdir, file) })),
    ],
  }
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
 * logs on both sides of `fast`; each answers with how many requests the isolate was serving.
 */
const OVERLAP = `
import { Client } from 'discord.js'

const client = new Client({ intents: [] })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let serving = 0

client.on('slow', async () => {
  await sleep(${LISTENER_MS})
  console.log('slow listener done')
})

export default {
  async fetch(request) {
    const { name } = await request.json()
    serving += 1
    const alongside = serving
    try {
      console.log('start', name)
      if (name === 'slow') {
        client.emit('slow')
        await sleep(${LISTENER_MS / 4})
      }
      console.log('end', name)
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

let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let mf: Miniflare

const worker = (name: string) => mf.getWorker(name)

const discordCalls = async () =>
  (await (await worker('discord')).fetch('https://calls.test/')).json() as Promise<
    ReadonlyArray<{ method: string; url: string; authorization: string | null; body: string }>
  >

/** Publish and enable `source` as workflow `name`, as a bot host would. */
const enable = async (
  name: string,
  source: string,
  grants: WorkflowGrants,
  secrets: ReadonlyArray<string> = [],
) => {
  const script = (await prepareScript(source)).find((module) => module.name === 'script.js')
  if (script === undefined) throw new Error('No script module')
  const { revision } = await storage.publishWorkflow({
    botId: BOT.id,
    name,
    source,
    bundle: script.source,
    packages: [],
    grants,
    events: [],
    intents: 0,
    route: true,
    schedules: [],
    secrets,
    actorId: HUMAN,
  })
  await storage.setEnabledRevision(BOT.id, name, revision, HUMAN, new Date())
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
  await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(BOT.id, TOKEN)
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
        {
          ...shared,
          name: 'dispatch',
          ...dispatch,
          bindings: {
            CLOUDFLARE_ACCOUNT_ID: 'account',
            DISPATCH_NAMESPACE: 'textile-test',
            CLOUDFLARE_NAMESPACE_TOKEN: NAMESPACE_TOKEN,
            STORAGE_SECRET: server.connection.secret,
          },
          serviceBindings: {
            DISPATCHER: { name: 'cloudflare', entrypoint: 'Namespace' },
            STORAGE: storageBinding,
          },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: 'cloudflare',
        },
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
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
        },
        { ...shared, name: 'discord', modules: true, script: fakeDiscord(BOT) },
      ],
    }),
  )
  await mf.ready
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
        name: expect.stringMatching(/^wf-[0-9a-f]{32}-1$/),
        metadata: expect.objectContaining({
          main_module: 'entry.js',
          compatibility_flags: ['nodejs_compat'],
          tags: [`bot-${BOT.id}`, expect.stringMatching(/^workflow-/)],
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

  it('keeps overlapping requests in one isolate apart: what they log and what they wait for', async () => {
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
        ['start fast', 'end fast'],
        ['start slow', 'end slow', 'slow listener done'],
        ['start warm', 'end warm'],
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
