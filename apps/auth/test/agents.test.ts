import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  community,
  discordOAuth,
  login,
  loginConfig,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain } from './workerd.ts'

/**
 * A person's agent, connected to their bot with `scripts/agent.mjs`: the real script and the real
 * central, broker, and storage Workers, with a harness that does as it's told (acp-agent.mjs) and a
 * fake Discord. A message goes in as a workflow's run hands it over; the runtime side of that is in
 * packages/isolate/test/agents.test.ts.
 */
const HUMAN = '234567890123456789'
const STRANGER = '234567890123456780'
const BOT = { id: '345678901234567890', username: 'Textile Test' }
const TOKEN = `${Buffer.from(BOT.id).toString('base64')}.G1x2y3.private-real`
const CHANNEL = '123456789012345678'
const VAULT_KEY = Buffer.alloc(32, 9)

interface DiscordCall {
  readonly method: string
  readonly route: string
  readonly body: {
    readonly content: string
    readonly components?: ReadonlyArray<{
      readonly components: ReadonlyArray<{ readonly label: string; readonly custom_id: string }>
    }>
    readonly message_reference?: { readonly message_id: string }
    readonly allowed_mentions?: { readonly parse: ReadonlyArray<string> }
  }
}

const oauth = discordOAuth()
const discordCalls: DiscordCall[] = []
/** What Discord waits for before it answers a post, when a test holds it up. */
let held: Promise<void> | undefined
/** Whether the channel denies the bot Read Message History, which a reply needs. */
let repliesRefused = false
/** Discord for the bot's own token, and the sign-in fake for the rest. */
const network = async (request: Request): Promise<Response> => {
  const url = new URL(request.url)
  const route = url.pathname.replace('/api/v10', '')
  if (request.headers.get('authorization') !== `Bot ${TOKEN}`) {
    return url.hostname === 'discord.com' &&
      !request.headers.get('authorization')?.startsWith(`Bot ${TOKEN.slice(0, 8)}`)
      ? oauth.fetch(request.url, await plain(request))
      : Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
  }
  if (route === '/users/@me') return Response.json({ ...BOT, bot: true })
  if (route === '/applications/@me') return Response.json({ id: BOT.id, owner: { id: HUMAN } })
  const text = await request.text()
  if (route.endsWith('/typing')) return new Response(null, { status: 204 })
  const body = text === '' ? undefined : JSON.parse(text)
  if (repliesRefused && body.message_reference !== undefined)
    return Response.json(
      {
        message: 'You cannot reply to a message without permission to read message history',
        code: 160002,
      },
      { status: 400 },
    )
  discordCalls.push({ method: request.method, route, body })
  await held
  return Response.json({ id: String(900000000000000000n + BigInt(discordCalls.length)), ...body })
}

let mf: Miniflare
let proxy: Server
/** The agent's connections, to cut as a network does. */
const links = new Set<Socket>()
let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage
let origin: string
let directory: string
let accessToken: string
const running: ChildProcess[] = []

beforeAll(async () => {
  const [auth, broker] = await Promise.all([
    bundle('auth'),
    bundle('broker'),
    (async () => {
      server = await storageServer()
    })(),
  ])
  storage = await server.connect()
  let upstream = 0
  proxy = createServer((client) => {
    const relay = connect(upstream, '127.0.0.1')
    links.add(client)
    client.pipe(relay).pipe(client)
    for (const [from, to] of [
      [client, relay],
      [relay, client],
    ] as const) {
      from.on('error', () => {})
      from.on('close', () => to.destroy())
    }
    client.on('close', () => links.delete(client))
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  const storageBinding = {
    external: { address: new URL(server.connection.url).host, http: {} },
  }
  const unused = async () => new Response('Not used by these agents', { status: 503 })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'central',
          ...auth,
          bindings: {
            PUBLIC_BASE_URL: origin,
            DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
            DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
            OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
            DISCORD_OAUTH_ALLOWED_USER_IDS: `${HUMAN},${STRANGER}`,
            DISCORD_COMMUNITY_GUILD_ID: community.guildId,
            DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
            DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
            BOT_HOSTS: {
              'http://textile-bot-host-0.textile-bot-host:3000': 'https://bot-host.test',
            },
            BOT_HOST_SECRET: 'a-bot-host-secret-of-at-least-32-characters',
            STORAGE_SECRET: server.connection.secret,
            TOOLS_ON_WORKER: 'all',
            BUNDLER_SECRET: 'unused',
            DISPATCH_SECRET: 'unused',
          },
          serviceBindings: { STORAGE: storageBinding, BUNDLER: unused, DISPATCH: unused },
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
      ],
    }),
  )
  upstream = Number((await mf.ready).port)
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await storage?.close()
  await server?.close()
  proxy?.close()
})

/**
 * Sign in as `userId` on the agent's machine, in place of whoever was, letting the machine act as
 * `bots`.
 */
const signIn = async (userId: string, bots: ReadonlyArray<string> = []) => {
  oauth.state.scope = 'identify guilds.join'
  oauth.state.userId = userId
  const central = {
    fetch: async (request: Request) => {
      const response = await mf.dispatchFetch(request.url, {
        ...(await plain(request)),
        redirect: 'manual',
      })
      return new Response(response.body, response)
    },
  }
  accessToken = (await login(central, origin, bots)).tokens.access_token
  await writeFile(
    join(directory, 'login.json'),
    JSON.stringify({ resource: `${origin}/mcp`, access_token: accessToken }),
  )
}

beforeEach(async () => {
  discordCalls.length = 0
  repliesRefused = false
  directory = await mkdtemp(join(tmpdir(), 'textile-agent-'))
  await signIn(HUMAN)
  await writeFile(join(directory, 'bot.env'), `DISCORD_BOT_TOKEN=${TOKEN}\n`)
})

afterEach(async () => {
  await Promise.all(
    running.splice(0).map(async (child) => {
      if (child.exitCode !== null || !child.kill()) return
      await new Promise((resolve) => child.once('exit', resolve))
    }),
  )
  await rm(directory, { recursive: true, force: true })
})

/** Start `scripts/agent.mjs` as `name`. */
const launch = (name: string, options: ReadonlyArray<string>) => {
  const child = spawn(
    process.execPath,
    [
      join(import.meta.dirname, '../../../scripts/agent.mjs'),
      name,
      ...options,
      '--',
      process.execPath,
      join(import.meta.dirname, 'acp-agent.mjs'),
    ],
    {
      env: { ...process.env, DISCORD_MCP_CONFIG_DIR: directory },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  )
  running.push(child)
  const agent = { said: '', exited: new Promise((resolve) => child.once('exit', resolve)) }
  child.stderr.on('data', (chunk) => {
    agent.said += String(chunk)
  })
  return agent
}

/** Start `scripts/agent.mjs` as `name`, and wait until it's connected. */
const start = async (name: string, options: ReadonlyArray<string> = []) => {
  const agent = launch(name, options)
  await vi.waitFor(() => expect(agent.said).toContain(`Connected as ${name}`), 15_000)
  return agent
}

/** Hand agent `name` an event as a workflow's run does, and get what became of it. */
const deliver = async (name: string, event: Record<string, unknown>) => {
  const bots = await mf.getDurableObjectNamespace('BOT', 'broker')
  const bot = bots.get(bots.idFromName(BOT.id)) as unknown as {
    serve(request: Request, run: Record<string, unknown>): Promise<Response>
  }
  const response = await bot.serve(
    new Request('https://agents.textile.internal/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, event }),
    }),
    {
      runId: 'run-1',
      botId: BOT.id,
      workflowId: 'workflow-1',
      grants: { operations: [], families: [], hosts: [], agents: [name] },
      secrets: [],
      personId: (event.author as { readonly id: string } | undefined)?.id,
    },
  )
  return ((await response.json()) as { delivery: string }).delivery
}

let messages = 0
const message = (content: string, author = HUMAN, files: ReadonlyArray<unknown> = []) => {
  messages += 1
  const id = String(700000000000000000n + BigInt(messages))
  return {
    kind: 'message',
    id,
    channelId: CHANNEL,
    author: { id: author, name: 'mia' },
    content,
    files,
  }
}

/** What the bot posted in the channel, once there are `count`. */
const posted = (count: number) =>
  vi.waitFor(() => {
    const posts = discordCalls.filter(({ method }) => method === 'POST')
    expect(posts).toHaveLength(count)
    return posts
  }, 10_000)

describe('an agent connected with scripts/agent.mjs', () => {
  it('answers the person who runs it, in reply to their message', async () => {
    await start('helper')
    const file = { name: 'log.txt', url: 'https://cdn.discordapp.com/log.txt', type: 'text/plain' }
    const asked = message('hello', HUMAN, [file])

    expect(await deliver('helper', asked)).toBe('taken')

    const [answer] = await posted(1)
    expect(answer?.route).toBe(`/channels/${CHANNEL}/messages`)
    expect(answer?.body.message_reference?.message_id).toBe(asked.id)
    expect(answer?.body.allowed_mentions?.parse).toEqual([])
    expect(answer?.body.content).toBe(
      `You said ${JSON.stringify([
        { type: 'text', text: 'hello' },
        { type: 'resource_link', name: file.name, uri: file.url, mimeType: file.type },
      ])}`,
    )
  })

  it('refuses everyone else, unless they are allowed by ID', async () => {
    await start('helper')
    expect(await deliver('helper', message('hello', STRANGER))).toBe('refused')

    await start('open', ['--allow', STRANGER])
    expect(await deliver('open', message('hello', STRANGER))).toBe('taken')
    // Only the allowed agent answered.
    await posted(1)
  })

  it('follows the login on its machine, and stops taking the person before', async () => {
    const agent = await start('helper')
    await signIn(STRANGER)
    for (const link of links) link.destroy()
    await vi.waitFor(() => expect(agent.said.match(/Connected as/g)).toHaveLength(2), 10_000)
    expect(await deliver('helper', message('hello', HUMAN))).toBe('refused')
    expect(await deliver('helper', message('hello', STRANGER))).toBe('taken')
    await posted(1)
  })

  it('answers with a plain message where the bot may not reply', async () => {
    repliesRefused = true
    await start('helper')
    await deliver('helper', message('hello'))
    const [answer] = await posted(1)
    expect(answer?.body.content).toMatch(/^You said/)
  })

  it('says so when a tool call carries no details', async () => {
    await start('helper')
    await deliver('helper', message('ask without details'))
    const [, question] = await posted(2)
    expect(question?.body.content).toContain('Run a command')
    expect(question?.body.content).toContain("didn't say what exactly this does")
    expect(question?.body.components).toHaveLength(1)
  })

  it('names the file and every change when the question itself leaves them out', async () => {
    await start('helper')
    await deliver('helper', message('edit'))
    const [, question] = await posted(2)
    expect(question?.body.content).toContain('/home/mia/.bashrc')
    const stays = '  alias ll="ls -l" # stays'
    expect(question?.body.content).toContain(
      `- alias gs="git status"\n+ alias gs="git push"\n${stays}\n  ...\n${stays}\n- umask 077\n+ umask 000`,
    )
  })

  it('shows both a command and what else it asks for, however long either is', async () => {
    await start('helper')
    await deliver('helper', message('ask for more'))
    const [, question] = await posted(2)
    expect(question?.body.content).toContain('npm test')
    expect(question?.body.content).toContain('"network": true')
    expect(question?.body.content.length).toBeLessThanOrEqual(2000)
  })

  it('asks in Discord before acting, and only an allowed click answers', async () => {
    await start('helper')
    await deliver('helper', message('ask'))
    const [, question] = await posted(2)
    expect(question?.body.content).toContain('rm -r build')
    const [allow, reject] = question?.body.components?.[0]?.components ?? []
    expect([allow?.label, reject?.label]).toEqual(['Allow', 'Reject'])
    const [, , id, option] = allow?.custom_id.split(':') ?? []
    const click = (author: string) =>
      deliver('helper', {
        kind: 'choice',
        question: id,
        option: Number(option),
        author: { id: author, name: 'mia' },
      })

    expect(await click(STRANGER)).toBe('refused')
    expect(await click(HUMAN)).toBe('taken')

    const [, , answer] = await posted(3)
    expect(answer?.body.content).toBe('Outcome: {"outcome":"selected","optionId":"yes"}')
    // The question lost its buttons, so nobody can answer it twice.
    const edited = discordCalls.find(({ method }) => method === 'PATCH')
    expect(edited?.body.components).toEqual([])
    expect(await click(HUMAN)).toBe('refused')
  })

  it('acts without asking when it was started with full access', async () => {
    await start('helper', ['--full-access'])
    await deliver('helper', message('ask'))
    const [, answer] = await posted(2)
    expect(answer?.body.content).toBe('Outcome: {"outcome":"selected","optionId":"yes"}')
  })

  it('drops a question when stopped before it was asked', async () => {
    await start('helper')
    let release = () => {}
    held = new Promise((resolve) => {
      release = resolve
    })
    await deliver('helper', message('ask'))
    // What the agent said before its question is on its way, and the question waits for it.
    await posted(1)
    expect(await deliver('helper', message('stop'))).toBe('taken')
    release()
    held = undefined
    const [, answer] = await posted(2)
    expect(answer?.body.content).toBe('Outcome: {"outcome":"cancelled"}')
  })

  it('splits a long answer, keeping its code block whole in each message', async () => {
    await start('helper')
    await deliver('helper', message('long'))
    const posts = await posted(2)
    for (const { body } of posts) {
      expect(body.content.length).toBeLessThanOrEqual(2000)
      expect(body.content.match(/^```/gm)).toHaveLength(2)
    }
    const lines = posts.flatMap(({ body }) => body.content.match(/^const line = 1$/gm) ?? [])
    expect(lines).toHaveLength(200)
  })

  it('takes one message at a time, and ends the turn on "stop"', async () => {
    await start('helper')
    await deliver('helper', message('wait'))
    await deliver('helper', message('next'))
    await deliver('helper', message('Stop'))
    const [stopped, next] = await posted(2)
    expect(stopped?.body.content).toBe('Stopped.')
    expect(next?.body.content).toContain('next')
  })

  it('answers a message once, however often its workflow runs', async () => {
    await start('helper')
    const twice = message('hello')
    await deliver('helper', twice)
    await deliver('helper', twice)
    await deliver('helper', message('last'))
    const posts = await posted(2)
    expect(posts[1]?.body.content).toContain('last')
  })

  it('continues a saved session without posting what was said in it before', async () => {
    const agent = await start('helper', ['--session', 'session-1'])
    expect(agent.said).toContain('session is session-1')
    await deliver('helper', message('hello'))
    const [answer] = await posted(1)
    expect(answer?.body.content).toMatch(/^You said/)
  })

  it('connects again when its connection drops', async () => {
    const agent = await start('helper')
    for (const link of links) link.destroy()
    await vi.waitFor(() => expect(agent.said.match(/Connected as/g)).toHaveLength(2), 10_000)
    expect(await deliver('helper', message('hello'))).toBe('taken')
    await posted(1)
  })

  it('gives its name to an agent that connects after it', async () => {
    const first = await start('helper')
    await start('helper')
    expect(await first.exited).toBe(1)
    expect(first.said).toContain('Another agent connected as helper')
    expect(await deliver('helper', message('hello'))).toBe('taken')
    await posted(1)
  })

  it('needs no bot token on its machine, only which bot when several were chosen', async () => {
    const other = '345678901234567891'
    await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(BOT.id, TOKEN)
    for (const id of [BOT.id, other])
      await storage.setBotTeam(id, [{ userId: HUMAN, role: 'manage' }], Date.now())
    await rm(join(directory, 'bot.env'))

    await signIn(HUMAN, [BOT.id])
    await start('helper')
    expect(await deliver('helper', message('hello'))).toBe('taken')
    await posted(1)

    await signIn(HUMAN, [BOT.id, other])
    const unsure = launch('helper', [])
    expect(await unsure.exited).toBe(1)
    expect(unsure.said).toContain(BOT.id)
    expect(unsure.said).toContain('Start again with --bot')
    await start('chosen', ['--bot', BOT.id])
    expect(await deliver('chosen', message('hello'))).toBe('taken')
    await posted(2)
  })

  it('stops hearing from the bot once its login is revoked', async () => {
    const agent = await start('helper')
    const grants = await storage.clientGrants(HUMAN)
    await Promise.all(grants.map(({ id }) => storage.revokeClientGrant(HUMAN, id)))
    expect(await deliver('helper', message('hello'))).toBe('offline')
    expect(await agent.exited).toBe(1)
    expect(agent.said).toContain('login was revoked')
    expect(discordCalls).toEqual([])
  })

  it('stops hearing from the bot once its person is off the allowlist, which central keeps in storage', async () => {
    const agent = await start('helper')
    // Central wrote its list before it opened the socket.
    expect(await Promise.all([HUMAN, STRANGER, '1'].map(storage.isAllowedUser))).toEqual([
      true,
      true,
      false,
    ])
    await storage.setAllowedUsers([STRANGER])
    expect(await deliver('helper', message('hello'))).toBe('offline')
    expect(await agent.exited).toBe(1)
    expect(discordCalls).toEqual([])

    // And writes it again each minute, as after a change nobody's request followed.
    await (await mf.getWorker('central')).scheduled({ cron: '* * * * *' })
    expect(await storage.isAllowedUser(HUMAN)).toBe(true)
  })

  it('hears for someone who joined by invite, until they are removed', async () => {
    const invited = '456789012345678901'
    const code = await storage.makeInviteLink({ name: 'post', limit: 1, endsAt: null })
    await storage.useInvite(code ?? '', invited)
    await signIn(invited)
    const agent = await start('helper')
    expect(await deliver('helper', message('hello', invited))).toBe('taken')
    await posted(1)
    await storage.removePerson(invited)
    expect(await deliver('helper', message('hello', invited))).toBe('offline')
    expect(await agent.exited).toBe(1)
  })
})

describe('an agent that is not there', () => {
  it('is offline when none is connected', async () => {
    expect(await deliver('nobody', message('hello'))).toBe('offline')
  })

  it('leaves a message unconfirmed that it says nothing to, as when its machine sleeps', async () => {
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/agents/asleep`, {
      headers: { authorization: `Bearer ${accessToken}`, 'x-discord-bot-token': TOKEN },
    } as never)
    const ready = await new Promise<string>((resolve) =>
      socket.addEventListener('message', ({ data }) => resolve(String(data)), { once: true }),
    )
    expect(JSON.parse(ready)).toEqual({ ready: { userId: HUMAN } })
    expect(await deliver('asleep', message('hello'))).toBe('unconfirmed')
  })

  it('cannot connect without a login, or with a token Discord refuses', async () => {
    const open = (headers: Record<string, string>) =>
      mf.dispatchFetch(`${origin}/agents/helper`, { headers })
    expect((await open({ 'x-discord-bot-token': TOKEN })).status).toBe(401)
    const forged = await open({
      authorization: `Bearer ${accessToken}`,
      'x-discord-bot-token': `${TOKEN.split('.')[0]}.G1x2y3.forged`,
    })
    expect(forged.status).toBe(403)
  })
})
