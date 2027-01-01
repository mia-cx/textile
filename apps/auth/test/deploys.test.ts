import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import type { DeployLimit, Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  discordOAuth,
  login,
  loginConfig,
  siteLogin,
} from '../../../packages/login/test/fake-discord.ts'
import { deploy } from '../../cli/src/deploy.ts'
import { bundle, plain } from './workerd.ts'

/**
 * Deploys from GitHub Actions, on the real central, broker, and storage Workers. GitHub is a key pair
 * made here, whose public half its key set serves; Discord answers the bot's own token; the bundling
 * and dispatch Workers are fakes that accept everything.
 */
const ORIGIN = 'https://staging.textile.test'
const OWNER = '234567890123456789'
const BOT = '345678901234567890'
const TOKEN = `${Buffer.from(BOT).toString('base64')}.G1x2y3.private-real`
const VAULT_KEY = Buffer.alloc(32, 9)
const SHA = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00'
const BUNDLER = `export default { fetch: async (request) =>
  Response.json(new URL(request.url).pathname === '/ids'
    ? { ids: [], collectors: [] }
    : { bundle: 'bundled:' + (await request.json()).source, packages: [] }) }`
/** Loads any code as listening for messages, as answering a route when it says \`fetch\`, and as declaring /shop when it says \`commands\`. */
const DISPATCH = `export default { fetch: async (request) => {
  if (new URL(request.url).pathname !== '/scripts') return Response.json({})
  const { script } = await request.json()
  const route = script.includes('fetch')
  const commands = script.includes('commands') ? [{ name: 'shop', description: 'Open the shop', type: 1 }] : []
  const result = { events: ['messageCreate'], intents: 513, route, schedules: [], commands, settings: [] }
  return Response.json({ outcome: { outcome: 'completed', result, logs: [] }, denied: [] })
} }`

const oauth = discordOAuth()
/** Who Discord says owns the bot. */
let owner = OWNER
let github: Awaited<ReturnType<typeof generateKeyPair>>
let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let siteToken: string
let agentToken: string

/** The commands the bot registered with Discord. */
const registered: string[] = []

const network = async (request: Request, keys: object) => {
  const { hostname, pathname } = new URL(request.url)
  if (hostname === 'token.actions.githubusercontent.com') return Response.json(keys)
  if (hostname === 'discord.com' && request.headers.get('authorization') === `Bot ${TOKEN}`) {
    // Discord won't remove any.
    if (request.method === 'DELETE') return new Response(null, { status: 503 })
    if (pathname.endsWith(`/applications/${BOT}/commands`)) {
      if (request.method === 'GET') {
        return Response.json(
          registered.map((name) => ({ name, type: 1, id: '700000000000000001' })),
        )
      }
      const command = JSON.parse(await request.text())
      registered.push(command.name)
      return Response.json({ ...command, id: '700000000000000001' })
    }
    return Response.json(
      pathname.endsWith('/applications/@me')
        ? { id: BOT, flags: 0, owner: { id: owner } }
        : { id: BOT, username: 'Textile Test', bot: true },
    )
  }
  return oauth.fetch(request.url, await plain(request))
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

/** What GitHub says about a push to the trusted repository's branch. */
const PUSH = {
  aud: `${ORIGIN}/bots/${BOT}`,
  event_name: 'push',
  ref: 'refs/heads/main',
  repository: 'octo/bot',
  repository_id: '1001',
  repository_owner_id: '2002',
  sha: SHA,
  workflow_ref: 'octo/bot/.github/workflows/deploy.yml@refs/heads/main',
}

/** A token GitHub signs for one request, saying `claims`. */
const sign = (claims: object = {}, { key = github.privateKey, lifetime = 300 } = {}) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ jti: crypto.randomUUID(), ...PUSH, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'github' })
    .setIssuer('https://token.actions.githubusercontent.com')
    .setIssuedAt(now - 600)
    .setNotBefore(now - 600)
    .setExpirationTime(now + lifetime)
    .sign(key)
}

interface Answer {
  readonly status: number
  readonly error?: string
  readonly result?: {
    readonly isError?: boolean
    readonly tools?: ReadonlyArray<{ readonly name: string }>
    readonly structuredContent: { readonly data: { readonly revision: number } }
    readonly content: ReadonlyArray<{ readonly text: string }>
  }
}

/** One MCP message sent with `token`. */
const send = async (token: string, method: string, params: object = {}): Promise<Answer> => {
  const response = await central.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  const text = await response.text()
  const data = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? '{}')
  return { status: response.status, ...JSON.parse(data) }
}
const call = (token: string, name: string, args: object = {}) =>
  send(token, 'tools/call', { name, arguments: args })

const LIMIT: DeployLimit = {
  grants: { families: ['message'], operations: [], hosts: [], agents: [] },
  secrets: ['API_KEY'],
  database: false,
  public: false,
}
const workflow = (name: string, more: object = {}) => ({
  name,
  source: "client.on('messageCreate', () => {})",
  grants: { families: ['message'] },
  ...more,
})

/** A dashboard request, as the person signed in on the site unless `token` is another's. */
const dashboard = async (path: string, body?: object, token = siteToken) => {
  const response = await central.fetch(
    new Request(`${ORIGIN}/api/dashboard/bots/${BOT}/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
const TRUST = { repository: 'octo/bot', branch: 'main', workflow: 'deploy.yml', limit: LIMIT }

beforeAll(async () => {
  github = await generateKeyPair('RS256')
  const keys = { keys: [{ ...(await exportJWK(github.publicKey)), kid: 'github', alg: 'RS256' }] }
  const [auth, broker] = await Promise.all([
    bundle('auth'),
    bundle('broker'),
    (async () => {
      server = await storageServer()
    })(),
  ])
  storage = await server.connect()
  const { compatibilityDate } = auth
  const STORAGE = { external: { address: new URL(server.connection.url).host, http: {} } }
  const outboundService = async (request: Request) => network(request, keys)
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
            DISCORD_OAUTH_ALLOWED_USER_IDS: OWNER,
            BOT_HOSTS: { 'http://bot-host-0:3000': 'https://bot-host.test' },
            BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
            STORAGE_SECRET: server.connection.secret,
            TOOLS_ON_WORKER: 'all',
            BUNDLER_SECRET: 'bundler-secret',
            DISPATCH_SECRET: 'dispatch-secret',
          },
          serviceBindings: { STORAGE, BUNDLER: 'bundler', DISPATCH: 'dispatch' },
          durableObjects: { BOT: { className: 'Bot', scriptName: 'broker' } },
          outboundService,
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
          outboundService,
        },
        { compatibilityDate, name: 'bundler', modules: true, script: BUNDLER },
        { compatibilityDate, name: 'dispatch', modules: true, script: DISPATCH },
      ],
    }),
  )
  await mf.ready
  await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(BOT, TOKEN)
  oauth.state.userId = OWNER
  await storage.setBotTeam(BOT, [{ userId: OWNER, role: 'manage' }], Date.now())
  agentToken = (await login(central, ORIGIN, [BOT])).tokens.access_token
  siteToken = await siteLogin(central, ORIGIN)
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
})

beforeEach(async () => {
  owner = OWNER
  await server.sql('DELETE FROM trusted_repositories')
  expect(await dashboard('repositories/trust', TRUST)).toEqual({
    status: 200,
    body: { done: 'trust-repository' },
  })
})

it('publishes and enables from a trusted repository, and records its commit', async () => {
  const published = await call(await sign(), 'discord_workflow_publish', workflow('hello'))
  expect(published.result?.isError).toBeFalsy()
  const { revision } = published.result?.structuredContent.data ?? {}
  const enabled = await call(await sign(), 'discord_workflow_enable', { name: 'hello', revision })
  expect(enabled.result?.isError).toBeFalsy()

  const commit = `octo/bot@${SHA}`
  expect(await storage.enabledRevisions(BOT)).toMatchObject([
    { name: 'hello', commit, publishedBy: OWNER },
  ])
  expect(await storage.changeLog(BOT, 3)).toMatchObject([
    { action: 'enable', via: 'github', commit },
    { action: 'publish', via: 'github', commit },
    { action: 'trust-repository', via: 'dashboard', subject: 'octo/bot, branch main, deploy.yml' },
  ])
  // Nothing else: no scripts, secrets, logs, or Discord calls.
  const { result } = await send(await sign(), 'tools/list')
  expect(result?.tools?.map(({ name }) => name).sort()).toEqual([
    'discord_workflow_enable',
    'discord_workflow_list',
    'discord_workflow_publish',
  ])
  expect((await call(await sign(), 'discord_secret_list')).result).toBeUndefined()
  // Nor who changed the bot, or what its workflows scheduled.
  const listed = await call(await sign(), 'discord_workflow_list')
  expect(Object.keys(listed.result?.structuredContent.data ?? {})).toEqual(['workflows'])
})

const OTHER_BOT = '345678901234567999'
it.each([
  {
    what: 'a fork',
    claims: {
      repository: 'mallory/bot',
      repository_id: '9',
      repository_owner_id: '9',
      workflow_ref: 'mallory/bot/.github/workflows/deploy.yml@refs/heads/main',
    },
  },
  {
    what: 'another branch',
    claims: {
      ref: 'refs/heads/dev',
      workflow_ref: 'octo/bot/.github/workflows/deploy.yml@refs/heads/dev',
    },
  },
  {
    what: 'a tag named like the branch',
    claims: {
      ref: 'refs/tags/main',
      workflow_ref: 'octo/bot/.github/workflows/deploy.yml@refs/tags/main',
    },
  },
  {
    what: 'a pull request',
    claims: {
      event_name: 'pull_request',
      ref: 'refs/pull/7/merge',
      workflow_ref: 'octo/bot/.github/workflows/deploy.yml@refs/pull/7/merge',
    },
  },
  {
    what: "a stranger's pull request, on the branch",
    claims: { event_name: 'pull_request_target' },
  },
  {
    what: 'another workflow file',
    claims: { workflow_ref: 'octo/bot/.github/workflows/test.yml@refs/heads/main' },
  },
  {
    what: "another repository's workflow",
    claims: { workflow_ref: 'mallory/x/.github/workflows/deploy.yml@refs/heads/main' },
  },
  { what: 'another bot', claims: { aud: `${ORIGIN}/bots/${OTHER_BOT}` } },
  { what: 'another Textile', claims: { aud: `https://textile.test/bots/${BOT}` } },
  { what: 'another service', claims: { aud: 'sts.amazonaws.com' } },
])('refuses a token for $what', async ({ claims }) => {
  const answer = await call(await sign(claims), 'discord_workflow_publish', workflow('refused'))
  expect([401, 403]).toContain(answer.status)
  expect(answer.result).toBeUndefined()
  expect((await storage.listWorkflows(BOT)).map(({ name }) => name)).not.toContain('refused')
})

it("refuses a token that expired, was used, or that GitHub didn't sign", async () => {
  const list = async (token: string) => (await call(token, 'discord_workflow_list')).status
  expect(await list(await sign({}, { lifetime: -60 }))).toBe(401)
  const forged = await generateKeyPair('RS256')
  expect(await list(await sign({}, { key: forged.privateKey }))).toBe(401)
  const token = await sign()
  expect(await list(token)).toBe(200)
  expect(await list(token)).toBe(401)
})

it('refuses the repository once its name is someone else’s, or its person can’t vouch for it', async () => {
  const list = async (claims = {}) =>
    (await call(await sign(claims), 'discord_workflow_list')).status
  expect(await list()).toBe(200)
  // The same name, on another account's new repository.
  expect(await list({ repository_id: '1002', repository_owner_id: '2003' })).toBe(403)
  expect(await list({ repository_owner_id: '2003' })).toBe(403)

  owner = '999999999999999999'
  expect(await list()).toBe(403)
  owner = OWNER
  expect(await list()).toBe(200)

  // Trusted long ago without a deploy, so its IDs were never pinned.
  await server.sql('UPDATE trusted_repositories SET repository_id = NULL, added_at = 0')
  expect(await list()).toBe(403)

  const [entry] = (await dashboard('repositories')).body.repositories as [{ id: string }]
  expect((await dashboard(`repositories/${entry.id}/remove`, {})).status).toBe(200)
  expect(await list()).toBe(403)
})

it('leaves a revision that asks for more to a person, and other people’s revisions alone', async () => {
  const published = await call(
    await sign(),
    'discord_workflow_publish',
    workflow('greedy', {
      grants: { families: ['message', 'role'], hosts: ['evil.test'] },
      secrets: ['API_KEY', 'BANK_KEY'],
      database: true,
    }),
  )
  expect(published.result?.isError).toBeFalsy()
  const refused = await call(await sign(), 'discord_workflow_enable', { name: 'greedy' })
  expect(refused.result?.isError).toBe(true)
  const said = refused.result?.content[0]?.text ?? ''
  for (const line of [
    'waits for a person',
    'families: role',
    'hosts: evil.test',
    'secrets: BANK_KEY',
    "the bot's database",
    `${ORIGIN}/dashboard/${BOT}/workflows/greedy?revision=1`,
  ]) {
    expect(said).toContain(line)
  }

  // An agent's draft, within the limit, which nobody asked the repository to run.
  await storage.publishWorkflow({
    botId: BOT,
    name: 'draft',
    source: '',
    bundle: '',
    packages: [],
    grants: LIMIT.grants,
    events: [],
    intents: 0,
    route: false,
    schedules: [],
    actorId: OWNER,
  })
  const draft = await call(await sign(), 'discord_workflow_enable', { name: 'draft' })
  expect(draft.result?.content[0]?.text).toContain("wasn't published by octo/bot")
})

it('leaves an HTTP route to a person unless the repository may answer the public', async () => {
  const route = workflow('hook', { source: 'export default { fetch: () => new Response() }' })
  const deployed = async () => {
    await call(await sign(), 'discord_workflow_publish', route)
    const { result } = await call(await sign(), 'discord_workflow_enable', { name: 'hook' })
    return result?.isError ? result.content[0]?.text : 'enabled'
  }
  expect(await deployed()).toContain('the public: an HTTP route')
  await dashboard('repositories/trust', { ...TRUST, limit: { ...LIMIT, public: true } })
  expect(await deployed()).toBe('enabled')
})

it('leaves commands to a person unless the repository may register them', async () => {
  const shop = workflow('shop', { source: 'commands' })
  const deployed = async () => {
    const published = await call(await sign(), 'discord_workflow_publish', shop)
    expect(published.result?.structuredContent.data).toMatchObject({ commands: ['/shop'] })
    const { result } = await call(await sign(), 'discord_workflow_enable', { name: 'shop' })
    return result?.isError ? result.content[0]?.text : 'enabled'
  }
  expect(await deployed()).toContain('create_application_command, for its commands: /shop')
  expect(registered).toEqual([])
  // The person the link sends there sees them.
  expect((await dashboard('workflows/shop/revisions/1')).body.revision).toMatchObject({
    commands: ['/shop'],
  })

  const grants = { ...LIMIT.grants, operations: ['create_application_command'] }
  await dashboard('repositories/trust', { ...TRUST, limit: { ...LIMIT, grants } })
  expect(await deployed()).toBe('enabled')
  expect(registered).toEqual(['shop'])

  // Stopping it succeeds though its command stays, with a warning on the site and for an agent.
  const warnings = [
    "Discord may still show /shop. Textile tries again the next time any of the bot's workflows is enabled, disabled, or deleted.",
  ]
  expect(await dashboard('workflows/shop/disable', {})).toEqual({
    status: 200,
    body: { done: 'disable', warnings },
  })
  expect((await dashboard('workflows/shop/enable', {})).body).toEqual({
    done: 'enable',
    warnings: [],
  })
  const { result } = await call(agentToken, 'discord_workflow_delete', { name: 'shop' })
  expect(result?.isError).toBeFalsy()
  expect(result?.structuredContent.data).toEqual({ name: 'shop', deleted: true, warnings })
})

it('leaves a workflow someone else runs to a person, until they run the repository’s revision', async () => {
  const { revision } = await storage.publishWorkflow({
    botId: BOT,
    name: 'theirs',
    source: '',
    bundle: '',
    packages: [],
    grants: LIMIT.grants,
    events: [],
    intents: 0,
    route: false,
    schedules: [],
    actorId: OWNER,
  })
  await storage.setEnabledRevision(BOT, 'theirs', revision, OWNER, new Date())
  await call(await sign(), 'discord_workflow_publish', workflow('theirs'))
  const refused = await call(await sign(), 'discord_workflow_enable', { name: 'theirs' })
  expect(refused.result?.content[0]?.text).toContain(
    "waits for a person: the workflow isn't new, and octo/bot didn't deploy what it runs now",
  )

  expect((await dashboard('workflows/theirs/enable', { revision: 2 })).status).toBe(200)
  await call(await sign(), 'discord_workflow_publish', workflow('theirs'))
  const enabled = await call(await sign(), 'discord_workflow_enable', { name: 'theirs' })
  expect(enabled.result?.structuredContent.data.revision).toBe(3)
})

it('keeps the pinned repository as a person changes its limit', async () => {
  const list = async (claims = {}) =>
    (await call(await sign(claims), 'discord_workflow_list')).status
  expect(await list()).toBe(200)
  await dashboard('repositories/trust', { ...TRUST, limit: { ...LIMIT, database: true } })
  expect(await list({ repository_id: '1002', repository_owner_id: '2003' })).toBe(403)
  expect(await list()).toBe(200)
})

it('has a repository wait once too many of its deploys were refused, and no other', async () => {
  const refused = { repository: 'octo/busy', repository_id: '7007' }
  const statuses = new Set<number>()
  for (let sent = 0; sent < 22; sent += 1) {
    statuses.add((await call(await sign(refused), 'discord_workflow_list')).status)
  }
  expect([...statuses]).toEqual([403, 429])
  expect((await call(await sign(), 'discord_workflow_list')).status).toBe(200)
})

it('takes trust only from a person on the site, and only as they sealed it', async () => {
  expect((await dashboard('repositories/trust', TRUST, agentToken)).status).toBe(403)
  const unknown = { ...LIMIT, grants: { ...LIMIT.grants, families: ['massage'] } }
  expect(await dashboard('repositories/trust', { ...TRUST, limit: unknown })).toMatchObject({
    status: 422,
    body: { error: expect.stringContaining('massage') },
  })

  // Whoever writes to storage can move a seal to a row of their own, but it opens for its own only.
  await server.sql("UPDATE trusted_repositories SET id = 'made-up'")
  expect((await call(await sign(), 'discord_workflow_list')).status).toBe(403)
})

it('runs `textile deploy` in a job: what may run does, and what asks for more fails the deploy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'textile-ci-'))
  const files = {
    'hello.ts': "import { Client } from 'discord.js'\nnew Client({ intents: [] })",
    'textile.toml': `[env.production]
      application_id = "${BOT}"
      [workflows.roles]
      main = "hello.ts"
      grants = { families = ["role"] }
      [workflows.greeter]
      main = "hello.ts"
      grants = { families = ["message"] }`,
  }
  for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text)
  const { fetch } = globalThis
  /** Each audience the job asked GitHub for a token for. */
  const asked: Array<string | null> = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin === ORIGIN) return central.fetch(request)
    if (url.hostname !== 'runner.test') return fetch(request)
    expect(request.headers.get('authorization')).toBe('Bearer job-token')
    asked.push(url.searchParams.get('audience'))
    return Response.json({ value: await sign({ aud: url.searchParams.get('audience') }) })
  })
  vi.stubEnv('TEXTILE_URL', `${ORIGIN}/mcp`)
  vi.stubEnv('GITHUB_REPOSITORY', 'octo/bot')
  vi.stubEnv('ACTIONS_ID_TOKEN_REQUEST_URL', 'https://runner.test/token?api-version=2.0')
  vi.stubEnv('ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'job-token')
  const lines: string[] = []
  const run = () =>
    deploy({
      directory,
      environment: 'production',
      confirm: undefined,
      yes: false,
      print: (line) => void lines.push(line),
    })
  try {
    await expect(run()).rejects.toThrow(/^Enabling roles failed: .*waits for a person/)
    // Besides the workflows other tests left running.
    expect(lines.filter((line) => !line.endsWith('keeps running.'))).toEqual([
      `Deploying to application ${BOT}, environment production, from octo/bot`,
      'Published roles, revision 1',
      'Published greeter, revision 1',
      'roles asks for new grants:',
      '  families: role',
      'greeter asks for new grants:',
      '  families: message',
      'Enabled greeter, revision 1',
    ])
    // One token for each request: the list, two publishes, and two enables.
    expect(asked).toEqual(Array(5).fill(`${ORIGIN}/bots/${BOT}`))

    vi.stubEnv('ACTIONS_ID_TOKEN_REQUEST_URL', undefined)
    await expect(run()).rejects.toThrow('id-token: write')
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})
