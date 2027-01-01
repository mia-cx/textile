import { OperationCatalog } from '@mia-cx/discord-catalog'
import { Effect } from 'effect'
import { beforeEach, describe, expect, it } from 'vitest'
import { type AgentDelivery, makeBroker } from '../src/broker.ts'
import { prepareScript } from '../src/bundle.ts'
import { type GatewayEvent, makeIsolateHost } from '../src/isolate-host.ts'

/**
 * `agents.connect` as a workflow runs it: which events it hands to the agent, and what the bot says
 * itself. The agent's side is in apps/auth/test/agents.test.ts.
 */
const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const USER = { id: '456789012345678901', username: 'mia', discriminator: '0' }
const GUILD = '223456789012345678'
const CHANNEL = '123456789012345678'

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))

/** The workflow as the docs show it. */
const script = await prepareScript(`
import { Client, GatewayIntentBits } from 'discord.js'
import { agents } from 'textile'

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages],
})
agents.connect(client, 'helper')
`)

let delivery: AgentDelivery
let delivered: Array<{ name: string; event: unknown }>
let calls: Array<{ method: string; route: string; body: unknown }>
beforeEach(() => {
  delivery = 'taken'
  delivered = []
  calls = []
})

const run = async (event: GatewayEvent, modules = script) => {
  const outcome = await makeIsolateHost().run({
    botId: BOT.id,
    queue: BOT.id,
    botUser: BOT,
    modules,
    timeoutMs: 15_000,
    input: { event },
    broker: makeBroker({
      operations: catalog.all,
      grants: {
        operations: [],
        families: ['message', 'interaction', 'webhook'],
        hosts: [],
        agents: ['helper', 'recorder'],
      },
      personId: USER.id,
      interaction: {
        id: '700000000000000001',
        token: 'interaction-token',
        applicationId: BOT.id,
      },
      discord: ({ method, route, body }) =>
        Effect.sync(() => {
          calls.push({ method, route, body })
          return { id: '1', channel_id: CHANNEL }
        }),
      agents: {
        deliver: async (name, given) => {
          delivered.push({ name, event: given })
          return delivery
        },
      },
      onDenied: ({ reason }) => {
        throw new Error(reason)
      },
    }),
  })
  expect(outcome).toMatchObject({ outcome: 'completed' })
}

const message = (more: Record<string, unknown>): GatewayEvent => ({
  t: 'MESSAGE_CREATE',
  d: {
    id: '900000000000000001',
    channel_id: CHANNEL,
    author: USER,
    content: '',
    timestamp: '2026-12-29T00:00:00.000Z',
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mentions: [],
    mention_roles: [],
    attachments: [],
    embeds: [],
    pinned: false,
    type: 0,
    ...more,
  },
})

const mentioned = message({
  guild_id: GUILD,
  content: `<@${BOT.id}> fix the build`,
  mentions: [BOT],
  attachments: [
    {
      id: '1',
      filename: 'log.txt',
      url: 'https://cdn.discordapp.com/log.txt',
      size: 3,
      content_type: 'text/plain',
    },
  ],
})

describe('agents.deliver', () => {
  it("hands over an event of the workflow's own, and says what became of it", async () => {
    const recorder = await prepareScript(`
import { Client, GatewayIntentBits } from 'discord.js'
import { agents } from 'textile'

const client = new Client({ intents: [GatewayIntentBits.DirectMessages] })
client.on('messageCreate', async (message) => {
  await message.reply(await agents.deliver('recorder', { kind: 'join', by: message.author.id }))
})
`)
    delivery = 'offline'
    await run(message({ content: 'record this' }), recorder)
    expect(delivered).toEqual([{ name: 'recorder', event: { kind: 'join', by: USER.id } }])
    expect(calls).toMatchObject([{ body: { content: 'offline' } }])
  })
})

describe('agents.connect', () => {
  it('hands over a message that mentions the bot, without the mention', async () => {
    await run(mentioned)
    expect(delivered).toEqual([
      {
        name: 'helper',
        event: {
          kind: 'message',
          id: '900000000000000001',
          channelId: CHANNEL,
          author: { id: USER.id, name: 'mia' },
          content: 'fix the build',
          files: [
            { name: 'log.txt', url: 'https://cdn.discordapp.com/log.txt', type: 'text/plain' },
          ],
        },
      },
    ])
    // The agent answers by itself.
    expect(calls).toEqual([])
  })

  it('hands over a direct message, and leaves the rest of a server alone', async () => {
    await run(message({ content: 'hello' }))
    expect(delivered).toMatchObject([{ event: { content: 'hello' } }])
    await run(message({ guild_id: GUILD, content: 'not for the bot' }))
    expect(delivered).toHaveLength(1)
  })

  it('says when the agent is not connected, and nothing when it refused', async () => {
    delivery = 'refused'
    await run(mentioned)
    expect(calls).toEqual([])
    delivery = 'offline'
    await run(mentioned)
    expect(calls).toMatchObject([
      {
        method: 'POST',
        route: `/channels/${CHANNEL}/messages`,
        body: { content: "**helper** isn't connected right now." },
      },
    ])
  })

  it('never calls an agent offline that may still act on the message', async () => {
    delivery = 'unconfirmed'
    await run(mentioned)
    expect(calls).toMatchObject([
      { body: { content: expect.stringContaining('may still act on it') } },
    ])
  })

  const click = (custom_id: string): GatewayEvent => ({
    t: 'INTERACTION_CREATE',
    d: {
      id: '700000000000000001',
      application_id: BOT.id,
      type: 3,
      token: 'interaction-token',
      version: 1,
      guild_id: GUILD,
      channel_id: CHANNEL,
      channel: { id: CHANNEL, type: 0 },
      member: { user: USER, roles: [], permissions: '0', joined_at: '2026-01-01T00:00:00.000Z' },
      app_permissions: '0',
      locale: 'en-US',
      entitlements: [],
      authorizing_integration_owners: {},
      data: { custom_id, component_type: 2 },
      message: mentioned.d as Record<string, unknown>,
    },
  })

  it('hands over a click on one of its questions, and leaves other buttons alone', async () => {
    await run(click('textile-agent:helper:0a1b:1'))
    expect(delivered).toEqual([
      {
        name: 'helper',
        event: {
          kind: 'choice',
          question: '0a1b',
          option: 1,
          author: { id: USER.id, name: 'mia' },
        },
      },
    ])
    // Acknowledged at once, without changing the message, which the agent edits.
    expect(calls).toMatchObject([
      { route: '/interactions/700000000000000001/interaction-token/callback', body: { type: 6 } },
    ])

    await run(click('textile-agent:other:0a1b:1'))
    await run(click('something-else'))
    expect(delivered).toHaveLength(1)
  })
})
