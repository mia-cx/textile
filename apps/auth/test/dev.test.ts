import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretVault, createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import { localBundler } from '@textile/isolate'
import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { discordOAuth, login, loginConfig } from '../../../packages/login/test/fake-discord.ts'
import { dev } from '../../cli/src/dev.ts'
import { D1_POOL, D1_TOKEN, fakeCloudflare, NAMESPACE_TOKEN } from '../../dispatch/test/fakes.ts'
import { bundle, dryRun, plain } from './workerd.ts'

/**
 * `textile dev`, on the real central, broker, dispatch, and storage Workers. The developer's machine
 * is this process; Discord, Cloudflare's API, and the bundling Worker are fakes, and an event goes in
 * as a bot host posts it.
 */
const HUMAN = '234567890123456789'
const BOT = { id: '345678901234567890', username: 'Textile Test' }
const TOKEN = `${Buffer.from(BOT.id).toString('base64')}.G1x2y3.private-real`
const CHANNEL = '123456789012345678'
const VAULT_KEY = Buffer.alloc(32, 9)
const DISPATCH_SECRET = 'dispatch-secret'
const STORED_SECRET = 'stored-on-textile'
const LOCAL_SECRET = 'kept-on-this-computer'

const oauth = discordOAuth()
/** What the bot's token posted to Discord, in order. */
const posted: string[] = []
/** The commands registered with Discord, each by its application and name. */
const registered: string[] = []
/** The bot's token and owner now, and whether Discord can say who the owner is. */
const discord = { token: TOKEN, owner: HUMAN, down: false }
const network = async (request: Request): Promise<Response> => {
  const { pathname } = new URL(request.url)
  if (request.headers.get('authorization') !== `Bot ${discord.token}`) {
    return oauth.fetch(request.url, await plain(request))
  }
  if (pathname.endsWith('/applications/@me')) {
    if (discord.down) return Response.json({}, { status: 500 })
    return Response.json({ id: BOT.id, flags: 1 << 19, owner: { id: discord.owner } })
  }
  if (pathname.endsWith('/users/@me')) return Response.json({ ...BOT, bot: true })
  if (pathname.endsWith('/commands')) {
    const command = JSON.parse(await request.text())
    registered.push(`${pathname.split('/').at(-2)} ${command.name}`)
    return Response.json({ ...command, id: '700000000000000001' })
  }
  if (!pathname.endsWith('/messages')) return Response.json({}, { status: 404 })
  const { content } = JSON.parse(await request.text())
  posted.push(content)
  return Response.json({ id: '900000000000000001', channel_id: CHANNEL, content })
}

const builds = localBundler()
/** The bundling Worker, in this process. */
const bundler = async (request: Request) =>
  Response.json(
    new URL(request.url).pathname === '/ids'
      ? { ids: [], collectors: [] }
      : await builds(JSON.parse(await request.text())),
  )

let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let origin: string
let directory: string
const lines: string[] = []

const freePort = async () => {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

beforeAll(async () => {
  const [auth, broker, dispatch, port] = await Promise.all([
    bundle('auth'),
    bundle('broker'),
    dryRun('dispatch', (file) => file.endsWith('.txt')),
    freePort(),
    (async () => {
      server = await storageServer()
    })(),
  ])
  origin = `http://127.0.0.1:${port}`
  storage = await server.connect()
  const STORAGE = { external: { address: new URL(server.connection.url).host, http: {} } }
  const BUNDLER = async (request: Request) => bundler(request)
  const shared = { compatibilityDate: '2026-10-01', compatibilityFlags: ['nodejs_compat'] }
  const unlimited = (namespace_id: string) => ({
    namespace_id,
    simple: { limit: 1_000, period: 10 as const },
  })
  const { cwd: _cwd, ...dispatching } = dispatch
  // As in apps/dispatch/test/dispatch.test.ts: the workerd that user code is tested in.
  process.env.MINIFLARE_WORKERD_PATH = createRequire(import.meta.resolve('@textile/isolate'))(
    'workerd',
  ).default
  mf = new Miniflare(
    convertV4MiniflareOptions({
      port,
      workers: [
        {
          name: 'central',
          ...auth,
          bindings: {
            PUBLIC_BASE_URL: origin,
            DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
            DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
            OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
            DISCORD_OAUTH_ALLOWED_USER_IDS: HUMAN,
            BOT_HOSTS: { 'http://bot-host-0:3000': 'https://bot-host.test' },
            BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
            STORAGE_SECRET: server.connection.secret,
            TOOLS_ON_WORKER: 'all',
            BUNDLER_SECRET: 'bundler-secret',
            DISPATCH_SECRET,
          },
          serviceBindings: { STORAGE, BUNDLER, DISPATCH: 'dispatch' },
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
          serviceBindings: { STORAGE },
          durableObjects: { BOT: 'Bot' },
          outboundService: network,
        },
        {
          ...shared,
          name: 'dispatch',
          ...dispatching,
          bindings: {
            CLOUDFLARE_ACCOUNT_ID: 'account',
            DISPATCH_NAMESPACE: 'textile-test',
            CLOUDFLARE_NAMESPACE_TOKEN: NAMESPACE_TOKEN,
            STORAGE_SECRET: server.connection.secret,
            DISPATCH_SECRET,
            FIRE_SCHEDULES: 'on',
            BUNDLER_SECRET: 'bundler-secret',
            CLOUDFLARE_D1_TOKEN: D1_TOKEN,
            SEALED_REVISIONS_ONLY: 'on',
          },
          serviceBindings: {
            DISPATCHER: { name: 'cloudflare', entrypoint: 'Namespace' },
            STORAGE,
            BUNDLER,
          },
          ratelimits: {
            ROUTES_PER_CALLER: unlimited('1'),
            ROUTES_IN_TOTAL: unlimited('2'),
            ACTIVITIES_PER_WORKER: unlimited('3'),
            ACTIVITIES_IN_TOTAL: unlimited('4'),
          },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService: 'cloudflare',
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
      ],
    }),
  )
  await mf.ready
  await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(BOT.id, TOKEN)
  await createSecretVault(VAULT_KEY, storage, { derivedKeys: true }).set(
    BOT.id,
    'API_KEY',
    STORED_SECRET,
  )
  await storage.setBotTeam(BOT.id, [{ userId: HUMAN, role: 'manage' }], Date.now())
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

/** The project's workflow: it answers a message with `reply` and its secret's length. */
const echo = (reply: string, more = '') => `
import { Client, GatewayIntentBits } from 'discord.js'
import { db, secrets } from 'textile'

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
})
client.on('messageCreate', async (message) => {
  const key = await secrets.get('API_KEY')
  console.log('token', client.token, 'key', key)
  await db.exec('CREATE TABLE IF NOT EXISTS heard (id INTEGER PRIMARY KEY)')
  await db.prepare('INSERT INTO heard DEFAULT VALUES').run()
  const heard = await db.prepare('SELECT count(*) AS n FROM heard').first('n')
  const content = ['${reply}', key.length, heard].join(' ')
  await client.rest.post('/channels/${CHANNEL}/messages', { body: { content } })
  // Past its grants, so Textile refuses it wherever it runs.
  await client.rest.delete('/channels/${CHANNEL}').catch((error) => console.log('refused', error.status))
})
${more}`

const save = (name: string, text: string) => writeFile(join(directory, name), text)

beforeEach(async () => {
  posted.length = 0
  lines.length = 0
  directory = await mkdtemp(join(tmpdir(), 'textile-dev-'))
  await mkdir(join(directory, 'src'))
  await save('src/echo.ts', echo('one'))
  // The workflow doesn't read the last two, so nothing it says is redacted of them.
  await save('.env.dev', `API_KEY=${LOCAL_SECRET}\nEMPTY=\nUNREAD=4\n`)
  await save(
    'textile.toml',
    `[env.dev]
    application_id = "${BOT.id}"
    [workflows.echo]
    main = "src/echo.ts"
    grants = { families = ["message"] }
    secrets = ["API_KEY"]
    database = true`,
  )
  oauth.state.userId = HUMAN
  const central = {
    fetch: async (request: Request) => {
      const response = await mf.dispatchFetch(request.url, {
        ...(await plain(request)),
        redirect: 'manual',
      })
      return new Response(response.body, response)
    },
  }
  const { tokens } = await login(central, origin, [BOT.id])
  await save(
    'login.json',
    JSON.stringify({ resource: `${origin}/mcp`, access_token: tokens.access_token }),
  )
  vi.stubEnv('DISCORD_MCP_CONFIG_DIR', directory)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

/** Start `textile dev`, and wait until it says it runs. */
const start = async () => {
  const stopping = new AbortController()
  const ended = dev({
    directory,
    confirm: undefined,
    yes: true,
    signal: stopping.signal,
    print: (line) => void lines.push(line),
  })
  const running = vi.waitFor(() => expect(lines.join('\n')).toContain('Running on this computer'))
  await Promise.race([running, ended])
  return { ended, stop: () => stopping.abort() }
}

const enabled = async () => {
  const [revision] = await storage.enabledRevisions(BOT.id)
  if (revision === undefined) throw new Error('Nothing is enabled.')
  return revision
}

/** Post a message event as a bot host does, and resolve how its run ended. */
const event = async () => {
  const { workflowId, revision } = await enabled()
  const dispatch = await mf.getWorker('dispatch')
  const response = await dispatch.fetch('https://dispatch.internal/runs', {
    method: 'POST',
    headers: { authorization: `Bearer ${DISPATCH_SECRET}` },
    body: JSON.stringify({
      botId: BOT.id,
      workflowId,
      revision,
      user: { ...BOT, bot: true },
      receivedAt: Date.now(),
      input: {
        event: {
          t: 'MESSAGE_CREATE',
          d: {
            id: '900000000000000002',
            channel_id: CHANNEL,
            guild_id: '223456789012345678',
            author: { id: HUMAN, username: 'someone', discriminator: '0', avatar: null },
            content: 'hello',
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
        },
      },
    }),
  })
  return response.json()
}

it("registers the workflow's commands on the environment's bot, and again as they change", async () => {
  const declaring = (...names: ReadonlyArray<string>) => {
    const commands = names.map((name) => ({ name, description: 'Open it' }))
    return echo('one', `new Client({ intents: [], commands: ${JSON.stringify(commands)} })`)
  }
  await save('src/echo.ts', declaring('shop'))
  const { ended, stop } = await start()
  expect(lines).toContain('  Commands to register: /shop')
  expect(registered).toEqual([`${BOT.id} shop`])

  await save('src/echo.ts', declaring('shop', 'sell'))
  await vi.waitFor(() => expect(registered).toEqual([`${BOT.id} shop`, `${BOT.id} sell`]), 10_000)
  stop()
  expect(await ended).toBe(true)
})

it('runs the code on this computer as it was last saved, and what was deployed once it stops', async () => {
  const { ended, stop } = await start()
  const deployed = await enabled()
  expect(await event()).toEqual({ outcome: 'completed' })
  expect(posted).toEqual([`one ${LOCAL_SECRET.length} 1`])

  // Neither the bot's token nor its stored secret reached this computer, and the run's record has
  // no value of this computer's either.
  const said = lines.join('\n')
  expect(said).toContain('echo: MESSAGE_CREATE completed in')
  expect(said).toContain('refused 403')
  for (const value of [TOKEN, STORED_SECRET, LOCAL_SECRET]) expect(said).not.toContain(value)
  const recorded = () =>
    storage.workflowRuns(BOT.id, { name: 'echo', since: new Date(0), limit: 10 })
  await vi.waitFor(async () => expect(await recorded()).toMatchObject([{ local: true }]))
  expect(JSON.stringify(await recorded())).not.toContain(LOCAL_SECRET)

  // Saved code runs without a deploy.
  await save('src/echo.ts', echo('two'))
  await vi.waitFor(() => expect(lines.at(-1)).toBe('Loaded echo'))
  await event()
  expect(posted.at(-1)).toBe(`two ${LOCAL_SECRET.length} 2`)
  expect((await enabled()).revision).toBe(deployed.revision)

  // Code that doesn't build leaves the last that did.
  await save('src/echo.ts', 'export default {')
  await vi.waitFor(() =>
    expect(lines.at(-1)).toContain('The last version that loaded keeps running'),
  )
  await event()
  expect(posted.at(-1)).toBe(`two ${LOCAL_SECRET.length} 3`)

  // Listening for something else takes a deploy, since Textile sends only what it knows of.
  await save('src/echo.ts', echo('three', "client.on('messageDelete', () => {})"))
  await vi.waitFor(() => expect(lines.at(-1)).toBe('Loaded echo'))
  expect(await enabled()).toMatchObject({
    revision: deployed.revision + 1,
    events: ['messageCreate', 'messageDelete'],
  })

  stop()
  expect(await ended).toBe(true)
  await vi.waitFor(async () => expect((await enabled()).developed).toBeUndefined())
  await event()
  // The user Worker, with the bot's stored secret and its own database.
  expect(posted.at(-1)).toBe(`three ${STORED_SECRET.length} 1`)
  await vi.waitFor(async () => expect(await recorded()).toHaveLength(4))
  expect((await recorded()).map(({ local }) => local)).toEqual([undefined, true, true, true])
  expect(lines.at(-1)).toBe('Stopped. The bot runs what was last deployed.')
  expect((await storage.changeLog(BOT.id, 20)).map(({ action }) => action)).toContain('develop')
}, 60_000)

it('ends for someone Textile no longer lets in, whose code gets no more events', async () => {
  const { ended } = await start()
  await storage.setAllowedUsers([])
  const stopped = expect(ended).rejects.toThrow('no longer manage the bot')
  await event()
  await stopped
  expect(posted).toEqual([expect.stringMatching(`^one ${STORED_SECRET.length} `)])
  await storage.setAllowedUsers([HUMAN])
}, 60_000)

it('ends for someone who connected with the bot’s token once they no longer manage the bot', async () => {
  const { fetch } = globalThis
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    return new URL(request.url).hostname === 'discord.com' ? network(request) : fetch(request)
  })
  vi.stubEnv('DISCORD_BOT_TOKEN', TOKEN)
  const tokens = createTokenVault(VAULT_KEY, storage, { derivedKeys: true })
  try {
    const { ended } = await start()
    await event()
    expect(posted).toEqual([`one ${LOCAL_SECRET.length} 1`])

    discord.token = `${TOKEN}-reset`
    discord.owner = '999999999999999999'
    await tokens.store(BOT.id, discord.token)
    const stopped = expect(ended).rejects.toThrow('no longer manage the bot')
    expect(await event()).toEqual({ outcome: 'completed' })
    await stopped
    expect(posted.at(-1)).toMatch(`one ${STORED_SECRET.length} `)
  } finally {
    vi.unstubAllGlobals()
    Object.assign(discord, { token: TOKEN, owner: HUMAN })
    await tokens.store(BOT.id, TOKEN)
  }
}, 60_000)

it('leaves an event to the deployed code while Discord can’t say who manages the bot', async () => {
  const { ended, stop } = await start()
  discord.down = true
  expect(await event()).toEqual({ outcome: 'completed' })
  discord.down = false
  expect(posted).toEqual([expect.stringMatching(`^one ${STORED_SECRET.length} `)])

  // Still connected, so the next one comes here.
  await event()
  expect(posted.at(-1)).toBe(`one ${LOCAL_SECRET.length} 1`)
  stop()
  await ended
}, 60_000)

it('serves only a run’s own requests, and never the bot’s stored secrets, whatever holds the socket', async () => {
  const { ended } = await start()
  const { access_token: accessToken } = JSON.parse(
    await readFile(join(directory, 'login.json'), 'utf8'),
  )
  const stopped = expect(ended).rejects.toThrow('on another computer')
  const connect = () =>
    new WebSocket(`${origin.replace('http', 'ws')}/agents/dev/echo?bot_id=${BOT.id}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    })
  const socket = connect()
  await stopped
  /** Resolves the next message Textile sends. */
  const next = () =>
    new Promise<Record<string, unknown>>((resolve) =>
      socket.addEventListener('message', ({ data }) => resolve(JSON.parse(String(data))), {
        once: true,
      }),
    )
  const asked = { call: 1, method: 'GET', headers: [], body: null }
  const secret = 'https://secrets.textile.internal/?name=API_KEY'

  const arriving = next()
  const ran = event()
  const { run } = await arriving
  socket.send(JSON.stringify({ ...asked, run, url: secret }))
  expect(await next()).toMatchObject({ call: 1, status: 403 })
  socket.send(
    JSON.stringify({ ...asked, run: 'made-up', url: 'https://discord.com/api/v10/users/@me' }),
  )
  expect(await next()).toMatchObject({ call: 1, status: 403 })
  const outcome = JSON.stringify({ outcome: 'completed', result: null, logs: [] })
  socket.send(JSON.stringify({ run, outcome }))
  expect(await ran).toEqual({ outcome: 'completed' })
  // The run is over, so nothing more is served for it.
  socket.send(JSON.stringify({ ...asked, run, url: 'https://discord.com/api/v10/users/@me' }))
  expect(await next()).toMatchObject({ call: 1, status: 403 })

  // A computer that goes away in the middle of a run fails it at once.
  const again = next()
  const broken = event()
  const { run: second } = await again
  socket.send(JSON.stringify({ run: second, taken: true }))
  socket.send(JSON.stringify({ ...asked, run: second, url: secret }))
  await next()
  socket.close()
  expect(await broken).toEqual({ outcome: 'crashed' })
  expect(posted).toEqual([])

  // One that never says it has the run, as a sleeping laptop doesn't, leaves it to the deployed code.
  const asleep = connect()
  await new Promise((resolve) => asleep.addEventListener('open', resolve, { once: true }))
  expect(await event()).toEqual({ outcome: 'completed' })
  expect(posted).toEqual([expect.stringMatching(`^one ${STORED_SECRET.length} `)])
  asleep.close()
}, 60_000)

it('stops when the environment’s bot becomes another', async () => {
  const { ended } = await start()
  const stopped = expect(ended).rejects.toThrow('names another bot for dev')
  await save(
    'textile.toml',
    `[env.dev]
    application_id = "456789012345678901"
    [workflows.echo]
    main = "src/echo.ts"`,
  )
  await stopped
}, 60_000)

it('takes a dev environment of its own, never the project’s main bot', async () => {
  await save(
    'textile.toml',
    `application_id = "${BOT.id}"
    [workflows.echo]
    main = "src/echo.ts"`,
  )
  await expect(start()).rejects.toThrow('Add one, as in [env.dev]')
})
