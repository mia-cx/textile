import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type BotRuntimes,
  createBotRuntimes,
  createSecretVault,
  createTokenVault,
} from '@textile/bot-host'
import { fakeGateway, manualClock } from '@textile/bot-host/testing'
import { DiscordRest, OperationCatalog } from '@textile/discord-api'
import {
  localBundler,
  makeIsolateHost,
  makeWorkflowHost,
  type WorkflowHost,
} from '@textile/isolate'
import { fixtureRegistry } from '@textile/isolate/testing'
import { inMemoryStorage } from '@textile/storage/testing'
import { Effect, Layer, Redacted } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deploy } from '../../cli/src/deploy.ts'
import { init } from '../../cli/src/init.ts'
import { rollBack, setSecret, showLogs } from '../../cli/src/operate.ts'
import { createBotLimiters, createRelay } from '../src/relay.ts'
import { nodeListener } from '../src/routes.ts'
import { botToken, config, discordOAuth, executor, login } from './login-fixture.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const TOKEN = botToken(BOT.id)
const GUILD = '223456789012345678'
const CHANNEL = '123456789012345678'
/** A guild text channel that scheduled workflows post to. */
const DIGEST_CHANNEL = '123456789012345679'
const HUMAN_A = '234567890123456789'
const HUMAN_B = '234567890123456780'
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
/** A Monday, 90 seconds before 09:00 UTC. */
const START = Date.parse('2026-11-02T08:58:30.000Z')
/** Guilds, GuildMessages, and MessageContent. */
const PING_INTENTS = 1 | (1 << 9) | (1 << 15)
/** `GUILDS` and `GUILD_VOICE_STATES`, which every bot identifies with for voice. */
const VOICE_INTENTS = 129
/** The application flag that allows the MessageContent intent. */
const GATEWAY_MESSAGE_CONTENT = 1 << 18

const PING_PONG = `
import { Client, Events, GatewayIntentBits } from 'discord.js'
import shout from 'shout'

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
})

client.on(Events.MessageCreate, async (message) => {
  if (message.content === 'ping') await message.reply(shout('pong'))
  if (message.content === 'status') client.user.setPresence({ activities: [{ name: 'ping' }], status: 'idle' })
})

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return
  await interaction.deferReply()
  await interaction.editReply('hello')
  await interaction.followUp('goodbye')
})

client.login(process.env.DISCORD_TOKEN)
`

const sent = (content: unknown) => ({
  id: '900000000000000002',
  channel_id: CHANNEL,
  author: BOT,
  content,
  timestamp: '2026-10-31T00:00:01.000Z',
  edited_timestamp: null,
  tts: false,
  mention_everyone: false,
  mentions: [],
  mention_roles: [],
  attachments: [],
  embeds: [],
  pinned: false,
  type: 0,
})

const message = (sequence: number, content: string) => ({
  op: 0,
  s: sequence,
  t: 'MESSAGE_CREATE',
  d: {
    ...sent(content),
    id: `90000000000000010${sequence}`,
    guild_id: GUILD,
    author: { id: HUMAN_A, username: 'mia', discriminator: '0' },
  },
})

const INTERACTION_TOKEN = 'interaction-token'

/** `/hello`, as Discord delivers it with the token that answers it. */
const slashCommand = (sequence: number) => ({
  op: 0,
  s: sequence,
  t: 'INTERACTION_CREATE',
  d: {
    id: '700000000000000001',
    application_id: BOT.id,
    type: 2,
    token: INTERACTION_TOKEN,
    version: 1,
    guild_id: GUILD,
    channel_id: CHANNEL,
    channel: { id: CHANNEL, type: 0 },
    member: {
      user: { id: HUMAN_A, username: 'mia', discriminator: '0' },
      roles: [],
      permissions: '0',
      joined_at: '2026-01-01T00:00:00.000Z',
    },
    app_permissions: '0',
    locale: 'en-US',
    entitlements: [],
    authorizing_integration_owners: {},
    data: { id: '800000000000000001', name: 'hello', type: 1 },
  },
})

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/**
 * The relay and bot host in one process, against a fake Discord: REST behind the relay's seam,
 * the Gateway on a local socket, and a clock that moves only when told to.
 */
const platform = async (shards = 1) => {
  const storage = await inMemoryStorage()
  const registry = await fixtureRegistry([
    {
      name: 'shout',
      version: '1.0.0',
      files: { 'index.js': 'module.exports = (s) => s.toUpperCase()' },
    },
  ])
  // Heartbeats are proven in the shard suite; keep them out of these windows.
  const gateway = await fakeGateway(100 * HOUR)
  const clock = manualClock(0.5, START)
  const log = vi.fn()
  const discord = { applicationFlags: GATEWAY_MESSAGE_CONTENT }
  const calls: Array<{
    token: string
    method: string
    route: string
    auth?: false
    body?: unknown
  }> = []
  /** Discord REST as the bot, for agent requests and workflow runs alike. */
  const client = (credential: Redacted.Redacted<string>): DiscordRest['Service'] => ({
    raw: undefined as never,
    request: (call) =>
      Effect.sync(() => {
        calls.push({
          token: Redacted.value(credential),
          method: call.method,
          route: call.route,
          ...(call.auth === undefined ? {} : { auth: call.auth }),
          ...(call.body === undefined ? {} : { body: call.body }),
        })
        if (call.route === '/users/@me') return BOT
        if (call.route === '/applications/@me') return { flags: discord.applicationFlags }
        // A response that quotes the credential it was sent with.
        if (call.route === `/channels/${CHANNEL}`) {
          return { id: CHANNEL, type: 0, echo: Redacted.value(credential) }
        }
        if (call.route === `/channels/${DIGEST_CHANNEL}`) {
          return { id: DIGEST_CHANNEL, type: 0, guild_id: GUILD }
        }
        if (call.route.endsWith('/callback')) return new ArrayBuffer(0)
        return sent((call.body as { content?: unknown } | undefined)?.content)
      }),
  })
  let workflows: WorkflowHost | undefined
  const bots: BotRuntimes = createBotRuntimes({
    vault: createTokenVault(Buffer.alloc(32, 1), storage),
    storage,
    clock,
    log,
    self: 'bot-host-0',
    // Leases are proven in the bot-host suite; keep their lapses out of these two days.
    leaseTtlMs: 1000 * HOUR,
    discordFetch: gateway.discordFetch({ shards, maxConcurrency: shards }),
    // Every shard's events, as the server wires them.
    onDispatch: (botId, t, d) => {
      const token = bots.tokenOf(botId)
      if (token === undefined || typeof d !== 'object' || d === null) return
      workflows?.dispatch({ botId, token, dispatch: { t, d: d as Record<string, unknown> } })
    },
  })
  const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))
  /** How many times the scheduler has armed its timer: once after each sync. */
  let armed = 0
  workflows = makeWorkflowHost({
    storage,
    isolates: makeIsolateHost(),
    bots,
    clock: {
      date: clock.date,
      schedule: (callback, ms) => {
        armed += 1
        return clock.schedule(callback, ms)
      },
    },
    operations: catalog.all,
    bundler: localBundler(registry.url),
    rest: (_botId, token) => ({ client: client(token), release: () => {} }),
    secrets: createSecretVault(Buffer.alloc(32, 1), storage),
    log,
  })
  await workflows.restore()
  await vi.waitFor(() => expect(armed).toBe(1))
  /** Move the clock by `ms`, past the next minute, and wait for the scheduler's sync there. */
  const pass = async (ms = MINUTE - (clock.date() % MINUTE)) => {
    const before = armed
    clock.advance(ms)
    await vi.waitFor(() => expect(armed).toBe(before + 1))
  }
  const oauth = discordOAuth()
  const relay = createRelay(
    { ...config, login: { ...config.login, allowedUserIds: [HUMAN_A, HUMAN_B] } },
    executor((token) => Layer.succeed(DiscordRest)(client(token)), {
      bots,
      scripts: true,
      workflows,
    }),
    oauth.fetch,
    { route: workflows.serve },
  )
  cleanup.push(
    () => storage.close(),
    registry.close,
    gateway.close,
    () => bots.close(),
    () => workflows?.close(),
  )

  /** Log in as `human` and return a function that calls a tool with the bot's token. */
  const agent = async (human: string) => {
    oauth.state.userId = human
    const { tokens } = await login(relay)
    return async (name: string, args: Record<string, unknown> = {}) => {
      const response = await relay.fetch(
        new Request('https://relay.test/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-method': 'tools/call',
            'mcp-name': name,
            'mcp-protocol-version': '2026-07-28',
            authorization: `Bearer ${tokens.access_token}`,
            'x-discord-bot-token': TOKEN,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
              name,
              arguments: args,
            },
          }),
        }),
      )
      const { result } = await response.json()
      return result as {
        isError?: boolean
        content: [{ text: string }]
        structuredContent: { data: unknown }
      }
    }
  }

  /** Shard `shardId`'s connection that identified with `intents`, once it has reconnected. */
  const identifiedWith = async (intents: number, shardId = 0) => {
    clock.advance(60_000)
    return vi.waitFor(() => {
      const connection = gateway.connections.find((c) =>
        c.received.some((p) => {
          const d = p.d as { intents?: number; shard?: number[] } | undefined
          return p.op === 2 && d?.intents === intents && d.shard?.[0] === shardId
        }),
      )
      if (connection === undefined) throw new Error(`No identify with intents ${intents}.`)
      return connection
    })
  }

  return {
    agent,
    calls,
    clock,
    discord,
    gateway,
    identifiedWith,
    log,
    oauth,
    pass,
    registry,
    relay,
    workflows,
  }
}

describe('workflows', () => {
  it('answer Gateway events while no agent is connected, and record who changed them', async () => {
    // Two shards: the events below arrive on the second.
    const { agent, calls, clock, discord, gateway, identifiedWith } = await platform(2)
    const asA = await agent(HUMAN_A)

    const published = await asA('discord_workflow_publish', {
      name: 'ping',
      source: PING_PONG,
      grants: { families: ['message', 'interaction', 'webhook'] },
      dependencies: { shout: '^1.0.0' },
    })
    expect(published.structuredContent.data).toMatchObject({
      name: 'ping',
      revision: 1,
      events: ['messageCreate', 'interactionCreate'],
      intents: ['Guilds', 'GuildMessages', 'MessageContent'],
      packages: ['shout@1.0.0'],
      enabled: false,
      warnings: [],
    })

    discord.applicationFlags = 0
    const refused = await asA('discord_workflow_enable', { name: 'ping' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0].text).toContain('MessageContent')

    discord.applicationFlags = GATEWAY_MESSAGE_CONTENT
    const enabled = await asA('discord_workflow_enable', { name: 'ping' })
    expect(enabled.structuredContent.data).toMatchObject({
      revision: 1,
      grants: { operations: [], families: ['message', 'interaction', 'webhook'], hosts: [] },
      enabled: true,
    })
    const connection = await identifiedWith(PING_INTENTS | VOICE_INTENTS, 1)

    // Two days without an agent call: the bot stays online for its workflow.
    clock.advance(48 * HOUR)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(connection.closeCode).toBeUndefined()
    calls.length = 0

    connection.send(message(2, 'ping'))
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        token: TOKEN,
        method: 'POST',
        route: `/channels/${CHANNEL}/messages`,
        body: expect.objectContaining({ content: 'PONG' }),
      }),
    )

    connection.send(slashCommand(3))
    await vi.waitFor(() => expect(calls.filter((call) => call.auth === false)).toHaveLength(3))
    expect(
      calls.filter((call) => call.auth === false).map((call) => [call.method, call.route]),
    ).toEqual([
      ['POST', '/interactions/700000000000000001/interaction-token/callback'],
      ['PATCH', `/webhooks/${BOT.id}/interaction-token/messages/%40original`],
      ['POST', `/webhooks/${BOT.id}/interaction-token`],
    ])

    connection.send(message(4, 'status'))
    await vi.waitFor(() =>
      expect(connection.received).toContainEqual({
        op: 3,
        d: { status: 'idle', afk: false, since: null, activities: [{ name: 'ping', type: 0 }] },
      }),
    )

    // Anyone with relay access and the bot's token manages its workflows.
    const asB = await agent(HUMAN_B)
    expect((await asB('discord_workflow_disable', { name: 'ping' })).isError).toBe(false)
    const listed = await asB('discord_workflow_list')
    expect(listed.structuredContent.data).toMatchObject({
      workflows: [{ name: 'ping', latestRevision: 1, enabled: null }],
      changes: [
        { workflowName: 'ping', action: 'disable', revision: null, actorId: HUMAN_B },
        { workflowName: 'ping', action: 'enable', revision: 1, actorId: HUMAN_A },
        { workflowName: 'ping', action: 'publish', revision: 1, actorId: HUMAN_A },
      ],
    })
    expect(
      gateway.connections.every((c) => c.closeCode === undefined || c.closeCode === 4000),
    ).toBe(true)
  }, 30_000)

  it('post on their cron schedule while no agent is connected', async () => {
    const { agent, calls, pass } = await platform()
    const asA = await agent(HUMAN_A)
    const published = await asA('discord_workflow_publish', {
      name: 'digest',
      source: `
        import { Client } from 'discord.js'
        const client = new Client({ intents: [], schedules: ['0 9 * * *'] })
        client.on('schedule', async ({ scheduledAt }) => {
          const channel = await client.channels.fetch('${DIGEST_CHANNEL}')
          await channel.send('Digest for ' + scheduledAt.toISOString().slice(0, 10))
        })
        export const ask = (channel) => channel.awaitMessages()`,
      grants: { families: ['channel', 'message'] },
    })
    // The channel written into the source and a collector's name publish, each with a warning.
    expect(published.structuredContent.data).toMatchObject({
      events: ['schedule'],
      schedules: ['0 9 * * *'],
      warnings: [
        expect.stringMatching(
          new RegExp(
            `^source: the Discord IDs written into it, ${DIGEST_CHANNEL}, .*defineSettings`,
          ),
        ),
        expect.stringMatching(/^source: it uses awaitMessages\. .*its own listener/),
      ],
    })
    await asA('discord_workflow_enable', { name: 'digest' })
    const digests = () =>
      calls
        .filter(
          (call) => call.method === 'POST' && call.route === `/channels/${DIGEST_CHANNEL}/messages`,
        )
        .map(({ token, body }) => [token, (body as { content: string }).content])

    // 08:59, then 09:00, with no agent call from here on.
    await pass()
    await pass()
    await vi.waitFor(() => expect(digests()).toEqual([[TOKEN, 'Digest for 2026-11-02']]))

    // Two days pass in one step, as if the host had stalled: the missed ticks run once, late.
    await pass(48 * HOUR)
    await pass()
    await vi.waitFor(() =>
      expect(digests()).toEqual([
        [TOKEN, 'Digest for 2026-11-02'],
        [TOKEN, 'Digest for 2026-11-04'],
      ]),
    )
    // Each tick is a run the agent can read, like an event's.
    await vi.waitFor(async () =>
      expect(
        (await asA('discord_workflow_logs', { name: 'digest' })).structuredContent.data,
      ).toMatchObject({
        runs: [
          { event: 'schedule 0 9 * * *', outcome: 'completed' },
          { event: 'schedule 0 9 * * *', outcome: 'completed' },
        ],
      }),
    )
  }, 30_000)

  it('keep answering when another workflow of the same bot crashes on the same event', async () => {
    const { agent, calls, identifiedWith, log } = await platform()
    const asA = await agent(HUMAN_A)
    const grants = { families: ['message'] }
    await asA('discord_workflow_publish', {
      name: 'hog',
      source: `
        import { Client } from 'discord.js'
        const client = new Client({ intents: [1, 512, 32768] })
        client.on('messageCreate', () => { const a = []; for (;;) a.push(new Array(1e6).fill(1)) })`,
      grants,
    })
    await asA('discord_workflow_publish', {
      name: 'ping',
      source: PING_PONG,
      grants,
      dependencies: { shout: '1.0.0' },
    })
    await asA('discord_workflow_enable', { name: 'hog' })
    await asA('discord_workflow_enable', { name: 'ping' })
    const connection = await identifiedWith(PING_INTENTS | VOICE_INTENTS)
    const pongs = () => calls.filter((call) => call.route === `/channels/${CHANNEL}/messages`)

    connection.send(message(2, 'ping'))
    connection.send(message(3, 'ping'))

    await vi.waitFor(() => expect(pongs()).toHaveLength(2), { timeout: 20_000 })
    // The hog now runs beside the other workflow rather than ahead of it, so it fails later.
    await vi.waitFor(
      () =>
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining('Workflow hog (revision 1) of bot'),
        ),
      { timeout: 20_000 },
    )
  }, 30_000)
})

describe('a bot deployed with the CLI', () => {
  const PING_FILE = `
    import { Client, Events, GatewayIntentBits } from 'discord.js'
    import { answer } from './lib/answer'

    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    })
    client.on(Events.MessageCreate, async (message) => {
      if (message.content === 'ping') await message.reply(answer('pong'))
    })
    client.login(process.env.DISCORD_TOKEN)`
  const toml = (...workflows: ReadonlyArray<string>) =>
    [`application_id = "${BOT.id}"`, ...workflows].join('\n')
  const workflowToml = (name: string, main: string, families = '"message"') =>
    `[workflows.${name}]\nmain = "${main}"\ngrants = { families = [${families}] }`

  /**
   * A person's project on disk, signed in to `platform()`, whose requests to Discord and the relay
   * stay in this process. `applicationId` is whose token they hold.
   */
  const project = async (files: Readonly<Record<string, string>>, applicationId = BOT.id) => {
    const running = await platform()
    const directory = await mkdtemp(join(tmpdir(), 'textile-deploy-'))
    const write = async (path: string, text: string) => {
      await mkdir(dirname(join(directory, path)), { recursive: true })
      await writeFile(join(directory, path), text)
    }
    const { tarball, integrity } = running.registry.dist('shout', '1.0.0')
    await write(
      'package.json',
      '{ "dependencies": { "discord.js": "^14.0.0", "shout": "^1.0.0" } }',
    )
    await write(
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/shout': { version: '1.0.0', resolved: tarball, integrity },
          // Textile would refuse this development tool, which isn't from its registry.
          'node_modules/linter': { version: '1.0.0', resolved: 'https://example.com/l.tgz' },
        },
      }),
    )
    for (const [path, text] of Object.entries(files)) await write(path, text)

    running.oauth.state.userId = HUMAN_A
    const { tokens, clientId } = await login(running.relay)
    await write(
      'config/login.json',
      JSON.stringify({
        resource: 'https://relay.test/mcp',
        client_id: clientId,
        access_token: tokens.access_token,
      }),
    )
    vi.stubEnv('DISCORD_MCP_CONFIG_DIR', join(directory, 'config'))
    vi.stubEnv('DISCORD_BOT_TOKEN', TOKEN)
    const requests: string[] = []
    const { fetch } = globalThis
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      const { host } = new URL(request.url)
      if (host === 'discord.com') return Response.json({ id: applicationId, name: 'Welcome Bot' })
      if (host !== 'relay.test') return fetch(request)
      requests.push(request.url)
      return running.relay.fetch(request)
    })
    cleanup.push(
      () => rm(directory, { recursive: true, force: true }),
      () => vi.unstubAllGlobals(),
      () => vi.unstubAllEnvs(),
    )

    const lines: string[] = []
    const asked: string[] = []
    return {
      ...running,
      directory,
      write,
      requests,
      /** Deploy, answering a question with `answer`, or with nobody there to ask. */
      deploy: async (answer?: boolean) => {
        lines.length = 0
        asked.length = 0
        const confirm = async (question: string) => {
          asked.push(question)
          return answer === true
        }
        return deploy({
          directory,
          confirm: answer === undefined ? undefined : confirm,
          yes: false,
          print: (line) => lines.push(line),
        })
      },
      lines,
      asked,
    }
  }

  it('answers events with several files and a pinned package, as ES modules or CommonJS', async () => {
    const { calls, deploy, identifiedWith, lines } = await project({
      'textile.toml': toml(
        workflowToml('ping', 'src/ping.ts'),
        workflowToml('hello', 'src/hello.js'),
      ),
      'src/ping.ts': PING_FILE,
      'src/lib/answer.ts': `
        import shout from 'shout'
        export const answer = (text: string): string => shout(text)`,
      'src/hello.js': `
        const { Client, Events, GatewayIntentBits } = require('discord.js')
        const { greet } = require('./lib/greet')
        const client = new Client({
          intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
        })
        client.on(Events.MessageCreate, async (message) => {
          if (message.content === 'ping') await message.reply(greet())
        })`,
      'src/lib/greet.js': `
        const shout = require('shout')
        exports.greet = () => shout('hello')`,
    })

    expect(await deploy(true)).toBe(true)
    expect(lines).toEqual([
      `Deploying to Welcome Bot (${BOT.id})`,
      'Published ping, revision 1',
      'Published hello, revision 1',
      'ping asks for new grants:',
      '  families: message',
      'hello asks for new grants:',
      '  families: message',
      'Enabled ping, revision 1',
      'Enabled hello, revision 1',
    ])

    const connection = await identifiedWith(PING_INTENTS | VOICE_INTENTS)
    connection.send(message(2, 'ping'))
    const replies = () =>
      calls
        .filter(({ route }) => route === `/channels/${CHANNEL}/messages`)
        .map(({ body }) => (body as { content: string }).content)
    await vi.waitFor(() => expect(replies().sort()).toEqual(['HELLO', 'PONG']))
  }, 30_000)

  it("enables nothing when one workflow fails to publish, and shows the server's reasons", async () => {
    const { agent, deploy } = await project({
      'textile.toml': toml(workflowToml('ping', 'ping.ts'), workflowToml('broken', 'broken.ts')),
      'ping.ts': PING_FILE,
      'lib/answer.ts': 'export const answer = (text: string) => text',
      'broken.ts': "import { Client } from 'discord.js'\nnew Client({ intents: [] })",
    })
    await expect(deploy(true)).rejects.toThrow(
      /^Publishing broken failed, so nothing was enabled: The workflow listens for no Gateway events[\s\S]*add a listener/,
    )
    const listed = await (await agent(HUMAN_A))('discord_workflow_list')
    expect(listed.structuredContent.data).toMatchObject({
      workflows: [{ name: 'ping', latestRevision: 1, enabled: null }],
    })
  }, 30_000)

  it('is run from the terminal: its secret set, its logs read, and its revisions rolled back', async () => {
    const { deploy, directory, identifiedWith } = await project({
      'textile.toml': toml(`${workflowToml('ping', 'ping.ts')}\nsecrets = ["API_KEY"]`),
      'ping.ts': `
        import { Client, Events, GatewayIntentBits } from 'discord.js'
        import { secrets } from 'textile'
        const client = new Client({
          intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
        })
        client.on(Events.MessageCreate, async (message) => {
          console.log(message.content, await secrets.get('API_KEY'))
          throw new Error('No answer')
        })`,
    })
    const said: string[] = []
    const command = { directory, print: (line: string) => void said.push(line) }

    await setSecret({ ...command, name: 'API_KEY', read: async () => 'hunter2-hunter2' })
    const acting = `Acting on Welcome Bot (${BOT.id})`
    expect(said.splice(0)).toEqual([acting, 'Set API_KEY.'])

    for (let revision = 1; revision <= 3; revision += 1) expect(await deploy(true)).toBe(true)
    await rollBack({ ...command, name: 'ping', revision: undefined })
    await rollBack({ ...command, name: 'ping', revision: undefined })
    expect(said.splice(0)).toEqual([
      acting,
      'Enabled ping, revision 2, with these grants:',
      '  families: message',
      acting,
      'Enabled ping, revision 1, with these grants:',
      '  families: message',
    ])
    await expect(rollBack({ ...command, name: 'ping', revision: undefined })).rejects.toThrow(
      'ping runs revision 1, its first.',
    )
    // Enough other changes that Textile's recent ones no longer show which revision ran before.
    await rollBack({ ...command, name: 'ping', revision: 3 })
    for (let change = 0; change < 20; change += 1) {
      await setSecret({ ...command, name: 'API_KEY', read: async () => 'hunter2-hunter2' })
    }
    await expect(rollBack({ ...command, name: 'ping', revision: undefined })).rejects.toThrow(
      'textile rollback ping 2',
    )
    await rollBack({ ...command, name: 'ping', revision: 1 })

    const connection = await identifiedWith(PING_INTENTS | VOICE_INTENTS)
    // Text that clears the terminal and sets its title, as a stranger can write it.
    connection.send(message(2, 'hi\u001b[2J\u001b]0;owned\u0007 there\rover'))
    await vi.waitFor(async () => {
      said.length = 0
      await showLogs({ ...command, name: 'ping', failed: true })
      expect(said).toEqual([
        acting,
        expect.stringMatching(/^2026-\S+ ping revision 1: MESSAGE_CREATE threw in \d+ ms$/),
        '  hi thereover [redacted]',
        expect.stringMatching(/^ {2}(Error: )?No answer/),
      ])
    })
  }, 30_000)

  it("doesn't roll back to a revision only a deleted workflow of the same name ran", async () => {
    const { agent, deploy, directory } = await project({
      'textile.toml': toml(workflowToml('ping', 'ping.ts')),
      'ping.ts': PING_FILE,
      'lib/answer.ts': 'export const answer = (text: string) => text',
    })
    await deploy(true)
    await (await agent(HUMAN_A))('discord_workflow_delete', { name: 'ping' })
    // Made again: revision 1 is published but turned down, and revision 2 runs.
    expect(await deploy(false)).toBe(false)
    expect(await deploy(true)).toBe(true)
    await expect(
      rollBack({ directory, print: () => {}, name: 'ping', revision: undefined }),
    ).rejects.toThrow("don't show which revision ran before 2")
  }, 30_000)

  it('answers a mention as `textile init` wrote it, which keeps the files a project has', async () => {
    const { calls, deploy, directory, identifiedWith } = await project({})
    const own = await readFile(join(directory, 'package.json'), 'utf8')
    await init(directory, BOT.id, () => {})
    expect(await readFile(join(directory, 'package.json'), 'utf8')).toBe(own)
    await expect(init(directory, BOT.id, () => {})).rejects.toThrow('already uses Textile')

    expect(await deploy(true)).toBe(true)
    const connection = await identifiedWith(1 | (1 << 9) | VOICE_INTENTS)
    const mention = message(2, `<@${BOT.id}> hi`)
    connection.send({ ...mention, d: { ...mention.d, mentions: [BOT] } })
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        token: TOKEN,
        method: 'POST',
        route: `/channels/${CHANNEL}/messages`,
        body: expect.objectContaining({ content: 'Hello!' }),
      }),
    )
  }, 30_000)

  it('sends Textile nothing when the token is for another application', async () => {
    const { deploy, requests } = await project(
      {
        'textile.toml': toml(workflowToml('ping', 'ping.ts')),
        'ping.ts': PING_FILE,
        'lib/answer.ts': 'export const answer = (text: string) => text',
      },
      '999999999999999999',
    )
    await expect(deploy(true)).rejects.toThrow('belongs to Welcome Bot (999999999999999999)')
    expect(requests).toEqual([])
  })

  it('asks only about grants the running workflow lacks, and leaves unlisted workflows running', async () => {
    const files = {
      'ping.ts': PING_FILE,
      'lib/answer.ts': 'export const answer = (text: string) => text',
    }
    const { asked, deploy, lines, write } = await project({
      ...files,
      'textile.toml': toml(workflowToml('ping', 'ping.ts'), workflowToml('old', 'ping.ts')),
    })
    await expect(deploy()).rejects.toThrow('textile deploy --yes')
    expect(lines).toEqual([`Deploying to Welcome Bot (${BOT.id})`])
    await deploy(true)
    expect(asked).toHaveLength(1)

    await write('textile.toml', toml(workflowToml('ping', 'ping.ts')))
    expect(await deploy()).toBe(true)
    expect(lines).toEqual([
      `Deploying to Welcome Bot (${BOT.id})`,
      'Published ping, revision 2',
      'Enabled ping, revision 2',
      "old isn't in textile.toml and keeps running.",
    ])

    await write('textile.toml', toml(workflowToml('ping', 'ping.ts', '"message", "role"')))
    expect(await deploy(false)).toBe(false)
    expect(lines).toEqual([
      `Deploying to Welcome Bot (${BOT.id})`,
      'Published ping, revision 3',
      'ping asks for new grants:',
      '  families: role',
      'Nothing was enabled.',
    ])
  }, 30_000)
})

describe('workflow routes', () => {
  /** Posts what a webhook sends, counts deliveries, and echoes what it saw of the request. */
  const WEBHOOK = `
import { Client } from 'discord.js'
import { kv } from 'textile'
const client = new Client({ intents: [] })

export default {
  async fetch(request) {
    const { text } = await request.json()
    await client.rest.post('/channels/${CHANNEL}/messages', { body: { content: text } })
    const deliveries = ((await kv.get('deliveries')) ?? 0) + 1
    await kv.set('deliveries', deliveries)
    console.log('delivery', deliveries)
    return Response.json(
      { url: request.url, cookie: request.headers.get('cookie'), deliveries },
      { headers: { 'set-cookie': 'relay-session=forged' } },
    )
  },
}
`

  it('answer external requests until the workflow is disabled or deleted', async () => {
    const { agent, calls, relay } = await platform()
    const asA = await agent(HUMAN_A)
    const post = (path = '', init: RequestInit = {}) =>
      relay.fetch(
        new Request(`https://relay.test/workflows/${BOT.id}/hook${path}`, {
          method: 'POST',
          body: JSON.stringify({ text: 'deployed' }),
          ...init,
        }),
      )

    await asA('discord_workflow_publish', {
      name: 'hook',
      source: WEBHOOK,
      grants: { families: ['message'] },
    })
    expect((await post()).status).toBe(404)

    const enabled = await asA('discord_workflow_enable', { name: 'hook' })
    expect(enabled.structuredContent.data).toMatchObject({
      events: [],
      route: `/workflows/${BOT.id}/hook`,
      enabled: true,
    })

    const answered = await post('/github?delivery=1', {
      headers: { cookie: 'relay-session=private' },
    })
    expect(answered.status).toBe(200)
    expect(await answered.json()).toEqual({
      url: `https://relay.test/workflows/${BOT.id}/hook/github?delivery=1`,
      cookie: null,
      deliveries: 1,
    })
    expect(answered.headers.get('set-cookie')).toBeNull()
    expect(answered.headers.get('content-security-policy')).toBe('sandbox')
    expect(calls).toContainEqual({
      token: TOKEN,
      method: 'POST',
      route: `/channels/${CHANNEL}/messages`,
      body: expect.objectContaining({ content: 'deployed' }),
    })

    expect((await post('', { body: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413)

    await asA('discord_workflow_disable', { name: 'hook' })
    expect((await post()).status).toBe(404)
    await asA('discord_workflow_enable', { name: 'hook' })
    // KV state outlasts the run, and each run is in the workflow's logs.
    expect(await (await post()).json()).toMatchObject({ deliveries: 2 })
    await vi.waitFor(async () => {
      const { runs } = (await asA('discord_workflow_logs', { name: 'hook' })).structuredContent
        .data as { runs: ReadonlyArray<unknown> }
      expect(runs).toEqual([
        expect.objectContaining({ event: 'HTTP POST', outcome: 'completed', logs: ['delivery 2'] }),
        expect.objectContaining({ event: 'HTTP POST', outcome: 'completed', logs: ['delivery 1'] }),
      ])
    })
    await asA('discord_workflow_delete', { name: 'hook' })
    expect((await post()).status).toBe(404)
  }, 30_000)

  it('keep binary bodies exact over HTTP, and stop a run once its caller gives up', async () => {
    const { agent, relay, workflows } = await platform()
    const asA = await agent(HUMAN_A)
    await asA('discord_workflow_publish', {
      name: 'echo',
      source: `export default {
        async fetch(request) {
          if (request.headers.has('x-spin')) for (;;) {}
          return new Response(await request.arrayBuffer())
        },
      }`,
      grants: {},
    })
    await asA('discord_workflow_enable', { name: 'echo' })
    const server = createServer(nodeListener(relay)).listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanup.push(() => server.close())
    const { port } = server.address() as AddressInfo
    // Not valid UTF-8, so a text round trip would change it.
    const bytes = Buffer.from([0xff, 0x00, 0xfe, 0x7b])
    /** POST `bytes` with the request target and Host sent exactly as given. */
    const post = (path: string, host: string) =>
      new Promise<Buffer>((resolve, reject) => {
        const request = httpRequest(
          { host: '127.0.0.1', port, path, method: 'POST', setHost: false, headers: { host } },
          (response) => {
            const chunks: Buffer[] = []
            response.on('data', (chunk: Buffer) => chunks.push(chunk))
            response.on('end', () => resolve(Buffer.concat(chunks)))
          },
        )
        request.on('error', reject)
        request.end(bytes)
      })
    const route = `/workflows/${BOT.id}/echo`

    // Including targets the handler's URL parser rewrites into the route.
    expect(await post(route, 'relay.test')).toEqual(bytes)
    expect(await post(`/x/..${route}`, 'relay.test')).toEqual(bytes)
    expect(await post(`/%2e${route}`, 'relay.test')).toEqual(bytes)
    expect(await post('/?x', `relay.test${route}?`)).toEqual(bytes)
    const url = `https://relay.test${route}`

    const started = Date.now()
    const abandoned = await workflows?.serve(
      BOT.id,
      'echo',
      { method: 'POST', url, headers: [['x-spin', '1']], body: '' },
      AbortSignal.timeout(500),
    )
    expect(abandoned?.status).toBe(504)
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 30_000)
})

describe('workflow state and logs', () => {
  it('count messages in KV, and show agents each run without its tokens', async () => {
    const { agent, calls, identifiedWith, log } = await platform()
    const asA = await agent(HUMAN_A)
    await asA('discord_workflow_publish', {
      name: 'counter',
      source: `
        import { Client } from 'discord.js'
        import { kv } from 'textile'

        const client = new Client({ intents: [1, 512, 32768] })

        client.on('messageCreate', async (message) => {
          if (message.content === 'shout') throw new Error('x'.repeat(100000))
          if (message.content === 'hoard') {
            await kv.set('a', 'x'.repeat(600000))
            await kv.set('b', 'x'.repeat(600000))
          }
          const count = ((await kv.get('count')) ?? 0) + 1
          await kv.set('count', count)
          console.log('message', count)
          if (message.content === 'count') await message.reply(String(count))
        })

        client.on('interactionCreate', async (interaction) => {
          const channel = await client.rest.get('/channels/' + interaction.channelId)
          console.log(interaction.token, JSON.stringify(channel))
          await kv.set('.', 'dot')
          const refused = await kv.get(interaction.token + '\\0').catch((error) => error.message)
          console.log(await kv.get('.'), refused, 'nul\\0 lone\\uD800')
          throw new Error('failed with ' + interaction.token)
        })`,
      grants: { families: ['message', 'channel'] },
    })
    await asA('discord_workflow_enable', { name: 'counter' })
    const connection = await identifiedWith(PING_INTENTS | VOICE_INTENTS)

    connection.send(message(2, 'one'))
    connection.send(message(3, 'hoard'))
    connection.send(message(4, 'count'))
    connection.send(slashCommand(5))
    connection.send(message(6, 'shout'))

    // The `set` past the limit stored nothing and threw, so its run counted nothing. Each `set` is its own write,
    // so the one before it, under the limit, stays.
    await vi.waitFor(
      () =>
        expect(calls).toContainEqual(
          expect.objectContaining({
            route: `/channels/${CHANNEL}/messages`,
            body: expect.objectContaining({ content: '2' }),
          }),
        ),
      { timeout: 20_000 },
    )
    type Runs = {
      runs: Array<{ event: string; outcome: string; error: string | null; logs: string[] }>
    }
    const runs = async (args: Record<string, unknown> = {}) =>
      (await asA('discord_workflow_logs', args)).structuredContent.data as Runs
    await vi.waitFor(async () => expect((await runs()).runs).toHaveLength(5), { timeout: 20_000 })

    expect((await runs({ name: 'counter', limit: 1 })).runs).toHaveLength(1)
    const failed = await runs({ failed: true })
    expect(failed.runs).toHaveLength(3)
    // A listener's error is cut like its logs, however long the message it throws.
    expect(failed.runs).toContainEqual(
      expect.objectContaining({ error: `Error: ${'x'.repeat(16_377)} [truncated]` }),
    )
    expect(failed.runs).toContainEqual(
      expect.objectContaining({
        event: 'MESSAGE_CREATE',
        outcome: 'threw',
        error: expect.stringContaining('past its limit of 1048576'),
      }),
    )
    expect(failed.runs).toContainEqual(
      expect.objectContaining({
        event: 'INTERACTION_CREATE',
        outcome: 'threw',
        error: 'Error: failed with [redacted]',
        logs: [
          `[redacted] {"id":"${CHANNEL}","type":0,"echo":"[redacted]"}`,
          // Keys URL parsing would drop, and text Postgres refuses, both still work.
          'dot A KV key is a non-empty string without NUL characters. nul\uFFFD lone\uFFFD',
        ],
      }),
    )
    const everything = JSON.stringify([await runs(), log.mock.calls])
    expect(everything).not.toContain(INTERACTION_TOKEN)
    expect(everything).not.toContain(TOKEN)
  }, 60_000)
})

/** Answers a webhook signed with HMAC-SHA256 over its body, under a secret it declares. */
const SIGNED_WEBHOOK = `
import { secrets } from 'textile'

export default {
  async fetch(request) {
    const secret = await secrets.get('WEBHOOK_SECRET')
    const undeclared = await secrets.get('DEPLOY_KEY').catch((error) => error.message)
    console.log('verifying with', secret)
    console.log('config', { secret })
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
    )
    const signature = request.headers.get('x-signature') ?? ''
    const valid = /^[0-9a-f]{64}$/.test(signature) &&
      await crypto.subtle.verify('HMAC', key, Uint8Array.fromHex(signature), await request.arrayBuffer())
    // JSON diagnostic context escapes the secret's line breaks and quotes.
    if (!valid) throw new Error('bad signature, expected one under ' + JSON.stringify({ secret }))
    return Response.json({ verified: true, undeclared })
  },
}
`

describe('workflow secrets', () => {
  it('verify a webhook with a secret set over MCP, which no tool, log, or error shows', async () => {
    const { agent, log, relay } = await platform()
    const asA = await agent(HUMAN_A)
    // Quotes, backslashes, and line breaks, which the console escapes when it formats an object.
    const SECRET_LINES = [
      '-----BEGIN TEST KEY-----',
      'whsec-7f3a9c2e1b8d4f60a5c7e9b1d3f5a7c9',
      "it's-0e1d2c3b4a5f6e7d8c9b0a1f2e3d4c5b\\[test].*",
      '-----END TEST KEY-----',
    ]
    const SECRET = SECRET_LINES.join('\n')
    const DEPLOY_KEY = 'deploy-key-0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a'
    const outputs: unknown[] = []
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await asA(name, args)
      outputs.push(result)
      return result
    }
    const post = (body: string, signature: string) =>
      relay.fetch(
        new Request(`https://relay.test/workflows/${BOT.id}/signed`, {
          method: 'POST',
          headers: { 'x-signature': signature },
          body,
        }),
      )
    const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('hex')

    const published = await call('discord_workflow_publish', {
      name: 'signed',
      source: SIGNED_WEBHOOK,
      grants: {},
      secrets: ['WEBHOOK_SECRET'],
    })
    expect(published.structuredContent.data).toMatchObject({ secrets: ['WEBHOOK_SECRET'] })

    const unset = await call('discord_workflow_enable', { name: 'signed' })
    expect(unset.isError).toBe(true)
    expect(unset.content[0].text).toContain('not set: WEBHOOK_SECRET')

    await call('discord_secret_set', { name: 'WEBHOOK_SECRET', value: SECRET })
    // Set, but not declared by the workflow.
    await call('discord_secret_set', { name: 'DEPLOY_KEY', value: DEPLOY_KEY })
    const listed = await call('discord_secret_list')
    expect(listed.structuredContent.data).toEqual({
      secrets: [
        { name: 'DEPLOY_KEY', setAt: expect.any(String) },
        { name: 'WEBHOOK_SECRET', setAt: expect.any(String) },
      ],
    })
    await call('discord_workflow_enable', { name: 'signed' })

    const body = JSON.stringify({ text: 'deployed' })
    const verified = await post(body, sign(body))
    expect(verified.status).toBe(200)
    expect(await verified.json()).toEqual({
      verified: true,
      undeclared:
        'The workflow did not declare secret DEPLOY_KEY. Publish it with DEPLOY_KEY in `secrets`.',
    })
    expect((await post(body, sign('forged'))).status).toBe(502)

    await vi.waitFor(async () => {
      const { runs } = (await call('discord_workflow_logs', { name: 'signed' })).structuredContent
        .data as { runs: ReadonlyArray<unknown> }
      // Redacted before it is formatted, so the object fits on one line.
      const logs = ['verifying with [redacted]', "config { secret: '[redacted]' }"]
      expect(runs).toEqual([
        expect.objectContaining({
          outcome: 'threw',
          error: 'Error: bad signature, expected one under {"secret":"[redacted]"}',
          logs,
        }),
        expect.objectContaining({ outcome: 'completed', logs }),
      ])
    })

    await call('discord_secret_delete', { name: 'DEPLOY_KEY' })
    expect((await call('discord_secret_delete', { name: 'DEPLOY_KEY' })).isError).toBe(true)
    expect((await call('discord_secret_list')).structuredContent.data).toEqual({
      secrets: [{ name: 'WEBHOOK_SECRET', setAt: expect.any(String) }],
    })

    const everything = JSON.stringify([outputs, log.mock.calls])
    for (const line of SECRET_LINES.slice(1, -1)) expect(everything).not.toContain(line)
    expect(everything).not.toContain(DEPLOY_KEY)
  }, 30_000)

  it('redact a long line of backslashes around a secret of backslashes in one pass', async () => {
    const { agent, relay } = await platform()
    const asA = await agent(HUMAN_A)
    // A matcher that lets each backslash read as one or two backtracks through 2^40 ways to fail
    // at each position of this line. Literal search reads it once, so this completes or times out.
    const SECRET = `${'\\'.repeat(40)}x`
    await asA('discord_workflow_publish', {
      name: 'hostile',
      source: `
import { secrets } from 'textile'
export default {
  async fetch() {
    const line = '\\\\'.repeat(4000) + (await secrets.get('BACKSLASHES'))
    console.log(line)
    console.log({ line })
    return new Response('logged')
  },
}`,
      grants: {},
      secrets: ['BACKSLASHES'],
    })
    await asA('discord_secret_set', { name: 'BACKSLASHES', value: SECRET })
    await asA('discord_workflow_enable', { name: 'hostile' })

    const response = await relay.fetch(
      new Request(`https://relay.test/workflows/${BOT.id}/hostile`, { method: 'POST' }),
    )
    expect(response.status).toBe(200)
    await vi.waitFor(async () => {
      const { runs } = (await asA('discord_workflow_logs', { name: 'hostile' })).structuredContent
        .data as { runs: ReadonlyArray<unknown> }
      // The secret's JSON-escaped form, 80 backslashes and an x, is searched for first, and takes
      // the 40 backslashes before the secret with it.
      expect(runs).toEqual([
        expect.objectContaining({
          logs: [
            `${'\\'.repeat(3960)}[redacted]`,
            `{\n  line: '${'\\'.repeat(7920)}[redacted]'\n}`,
          ],
        }),
      ])
    })
  }, 30_000)

  // Proves the Activity's client secret stays with Textile's sign-in: no run can read it.
  it("refuses a workflow that declares the Activity's client secret", async () => {
    const { agent } = await platform()
    const asA = await agent(HUMAN_A)

    const published = await asA('discord_workflow_publish', {
      name: 'reader',
      source: 'export default { fetch: () => new Response("ok") }',
      grants: {},
      secrets: ['DISCORD_CLIENT_SECRET'],
    })

    expect(published.isError).toBe(true)
    expect(published.content[0].text).toContain('DISCORD_CLIENT_SECRET')
  })
})

describe("a bot's shared limiter", () => {
  it("keeps a reset token's late failures from blocking its successor", async () => {
    const [retired, current] = [botToken(BOT.id, 'retired'), botToken(BOT.id, 'current')]
    const reached: string[] = []
    // Discord rejects the retired token and accepts its successor.
    const discordFetch: typeof fetch = async (_url, init) => {
      const token = new Headers(init?.headers).get('authorization')?.replace(/^Bot /, '') ?? ''
      reached.push(token)
      return token === retired
        ? Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
        : Response.json({ id: CHANNEL })
    }
    const limiters = createBotLimiters(
      { timeoutMs: 1000, retries: 0, maxRateLimitWaitMs: 0 },
      discordFetch,
    )
    const call = (token: string) => {
      const { client, release } = limiters.lend(BOT.id, Redacted.make(token))
      return Effect.runPromiseExit(
        client.request({
          method: 'GET',
          route: `/channels/${CHANNEL}`,
          operationFamily: 'channel',
        }),
      ).finally(release)
    }

    // A workflow run queued before the reset keeps failing with the old token.
    for (let i = 0; i < 30; i += 1) await call(retired)
    const blocked = reached.filter((token) => token === retired).length

    expect(blocked).toBeLessThan(30)
    expect((await call(current))._tag).toBe('Success')
    expect(reached.at(-1)).toBe(current)
  })

  it("keeps a reset token's failure that lands after its successor started from blocking it", async () => {
    const [retired, current] = [botToken(BOT.id, 'retired'), botToken(BOT.id, 'current')]
    const reached: string[] = []
    let answer = () => {}
    // The retired token's request waits at Discord until the test lets it fail.
    const discordFetch: typeof fetch = async (_url, init) => {
      const token = new Headers(init?.headers).get('authorization')?.replace(/^Bot /, '') ?? ''
      reached.push(token)
      if (token !== retired) return Response.json({ id: CHANNEL })
      await new Promise<void>((resolve) => {
        answer = resolve
      })
      return Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
    }
    const limiters = createBotLimiters(
      { timeoutMs: 1000, retries: 0, maxRateLimitWaitMs: 0 },
      discordFetch,
    )
    const call = (token: string) => {
      const { client, release } = limiters.lend(BOT.id, Redacted.make(token))
      return Effect.runPromiseExit(
        client.request({
          method: 'GET',
          route: `/channels/${CHANNEL}`,
          operationFamily: 'channel',
        }),
      ).finally(release)
    }

    // The successor is already queued in the route's bucket when the retired request fails.
    const late = call(retired)
    await vi.waitFor(() => expect(reached).toEqual([retired]))
    const successor = call(current)
    answer()
    expect((await late)._tag).toBe('Failure')
    expect((await successor)._tag).toBe('Success')
    expect((await call(current))._tag).toBe('Success')
    expect(reached).toEqual([retired, current, current])
  })

  it('sends nothing more for a bot once another bot host serves it', async () => {
    const token = botToken(BOT.id, 'current')
    const reached = vi.fn(async () => Response.json({ id: CHANNEL }))
    let serving = true
    const limiters = createBotLimiters(
      { timeoutMs: 1000, retries: 0, maxRateLimitWaitMs: 0 },
      reached,
      () => serving,
    )
    // A workflow run admitted while this host held the bot.
    const { client, release } = limiters.lend(BOT.id, Redacted.make(token))
    const call = () =>
      Effect.runPromiseExit(
        client.request({
          method: 'GET',
          route: `/channels/${CHANNEL}`,
          operationFamily: 'channel',
        }),
      )

    expect((await call())._tag).toBe('Success')
    // This host lost the bot's REST lease, and another took it.
    serving = false
    expect((await call())._tag).toBe('Failure')
    release()
    expect(reached).toHaveBeenCalledTimes(1)
  })
})
