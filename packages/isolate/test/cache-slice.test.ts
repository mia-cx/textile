import { createGatewayCache } from '@textile/bot-host'
import { describe, expect, it } from 'vitest'
import { prepareScript } from '../src/bundle.ts'
import { type GatewayEvent, makeIsolateHost } from '../src/isolate-host.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const USER = { id: '456789012345678901', username: 'mia', discriminator: '0' }
const GUILD = '223456789012345678'
const CHANNEL = '123456789012345678'
const MODS = '523456789012345678'
const MESSAGE = '900000000000000001'
const MANAGE_MESSAGES = String(1 << 13)

/** A bot host's cache that has seen the guild and a message in it, as a shard would. */
const cacheWithMessage = () => {
  const cache = createGatewayCache()
  cache.apply(BOT.id, 0, 'GUILD_CREATE', {
    id: GUILD,
    name: 'Textile',
    owner_id: BOT.id,
    roles: [
      { id: GUILD, name: '@everyone', permissions: '0', position: 0 },
      { id: MODS, name: 'Mods', permissions: MANAGE_MESSAGES, position: 1 },
    ],
    channels: [{ id: CHANNEL, type: 0, name: 'general' }],
  })
  cache.apply(BOT.id, 0, 'MESSAGE_CREATE', messageData('hello'))
  return cache
}

const messageData = (content: string) => ({
  id: MESSAGE,
  channel_id: CHANNEL,
  guild_id: GUILD,
  author: USER,
  member: { roles: [MODS], joined_at: '2026-01-01T00:00:00.000Z' },
  content,
  timestamp: '2026-10-31T00:00:00.000Z',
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

/**
 * Run `source` on `event` in workerd, seeded with what the cache holds for it. `broker` answers
 * its Discord calls.
 */
const runSeeded = async (
  source: string,
  event: GatewayEvent,
  cache = cacheWithMessage(),
  broker = async (_: Request) => new Response(null, { status: 404 }),
) => {
  const slice = cache.apply(BOT.id, 0, event.t, event.d)
  return makeIsolateHost().run({
    botId: BOT.id,
    queue: BOT.id,
    botUser: BOT,
    modules: await prepareScript(source),
    timeoutMs: 10_000,
    input: { event, ...(slice && { slice }) },
    broker,
  })
}

const THREAD = '123456789012345679'
const PRIVATE_THREAD = 12
/** A thread as Discord's API returns it. */
const thread = {
  id: THREAD,
  guild_id: GUILD,
  parent_id: CHANNEL,
  type: PRIVATE_THREAD,
  name: 'plans',
  thread_metadata: { archived: false, auto_archive_duration: 1440, locked: false },
}
/** A reaction in the thread. Discord never says what kind of channel one is in. */
const threadReaction = {
  t: 'MESSAGE_REACTION_ADD',
  d: {
    user_id: USER.id,
    channel_id: THREAD,
    message_id: MESSAGE,
    guild_id: GUILD,
    emoji: { id: null, name: '👍' },
  },
}

describe('a workflow on an event in a thread', () => {
  const threadMessage = { ...messageData('hi'), channel_id: THREAD, channel_type: PRIVATE_THREAD }

  it.each([
    [
      'a reaction in a thread the bot host has cached',
      threadReaction,
      [['GUILD_CREATE', { id: GUILD, name: 'Textile', roles: [], threads: [thread] }]] as const,
    ],
    [
      'a reaction in a thread the bot host knows only from its messages',
      threadReaction,
      [['MESSAGE_CREATE', threadMessage]] as const,
    ],
    ['a message in a thread the bot host never saw', { t: 'MESSAGE_CREATE', d: threadMessage }, []],
  ])('hands over %s with its thread', async (_, event, seen) => {
    const cache = createGatewayCache()
    for (const [t, d] of seen) cache.apply(BOT.id, 0, t, d)

    const outcome = await runSeeded(
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
const log = ({ channel }) => console.log(channel.isThread(), channel.type, channel.partial)
client.on('messageCreate', log)
client.on('messageReactionAdd', (reaction) => log(reaction.message))
`,
      event,
      cache,
    )

    expect(outcome).toEqual({
      outcome: 'completed',
      result: null,
      logs: [`true ${PRIVATE_THREAD} false`],
    })
  })

  it.each([
    ['channel.fetch()', 'await message.channel.fetch()'],
    ['client.channels.fetch()', 'await client.channels.fetch(message.channelId)'],
    ['guild.channels.fetch()', 'await message.guild.channels.fetch(message.channelId)'],
  ])('fetches a thread the bot host never saw with %s', async (_, fetched) => {
    const calls: string[] = []
    const outcome = await runSeeded(
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('messageReactionAdd', async ({ message }) => {
  console.log(message.channel.partial)
  const channel = ${fetched}
  console.log(channel.isThread(), channel.name, channel === message.channel)
  await message.channel.setArchived(true)
})
`,
      threadReaction,
      createGatewayCache(),
      async (request) => {
        calls.push(`${request.method} ${new URL(request.url).pathname}`)
        return Response.json(thread)
      },
    )

    expect(outcome).toEqual({
      outcome: 'completed',
      result: null,
      logs: ['true', 'true plans true'],
    })
    expect(calls).toEqual([`GET /api/v10/channels/${THREAD}`, `PATCH /api/v10/channels/${THREAD}`])
  })
})

describe("a workflow seeded from its bot host's Gateway cache", () => {
  it.each([
    [
      'messageDelete',
      { t: 'MESSAGE_DELETE', d: { id: MESSAGE, channel_id: CHANNEL, guild_id: GUILD } },
      "(message) => console.log(message.content, 'in', message.channel.name, 'by', message.author.username)",
      'hello in general by mia',
    ],
    [
      'messageUpdate',
      { t: 'MESSAGE_UPDATE', d: messageData('hello, edited') },
      "(before, after) => console.log(before.content, '->', after.content)",
      'hello -> hello, edited',
    ],
  ])('hands %s the message as it was cached', async (name, event, listener, logged) => {
    const outcome = await runSeeded(
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('${name}', ${listener})
`,
      event,
    )

    expect(outcome).toEqual({ outcome: 'completed', result: null, logs: [logged] })
  })

  it.each([
    ['a leave', null, 'lounge -> none'],
    ['a move', '143456789012345678', 'lounge -> stage'],
  ])('hands voiceStateUpdate the channel before %s', async (_, channelId, logged) => {
    const LOUNGE = '133456789012345678'
    const cache = createGatewayCache()
    cache.apply(BOT.id, 0, 'GUILD_CREATE', {
      id: GUILD,
      name: 'Textile',
      roles: [{ id: GUILD, name: '@everyone', permissions: '0', position: 0 }],
      channels: [
        { id: LOUNGE, type: 2, name: 'lounge' },
        { id: '143456789012345678', type: 2, name: 'stage' },
      ],
      voice_states: [{ user_id: USER.id, channel_id: LOUNGE, session_id: 'session' }],
    })

    const outcome = await runSeeded(
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('voiceStateUpdate', (before, after) =>
  console.log(before.channel?.name ?? 'none', '->', after.channel?.name ?? 'none'))
`,
      {
        t: 'VOICE_STATE_UPDATE',
        d: { guild_id: GUILD, user_id: USER.id, channel_id: channelId, session_id: 'session' },
      },
      cache,
    )

    expect(outcome).toEqual({ outcome: 'completed', result: null, logs: [logged] })
  })

  it("hands voiceStateUpdate the left channel's ID on a resumed shard, which never saw the guild", async () => {
    const LOUNGE = '133456789012345678'
    const update = (channelId: string | null) => ({
      t: 'VOICE_STATE_UPDATE',
      d: { guild_id: GUILD, user_id: USER.id, channel_id: channelId, session_id: 'session' },
    })
    const cache = createGatewayCache()
    cache.apply(BOT.id, 0, 'RESUMED', {})
    cache.apply(BOT.id, 0, update(LOUNGE).t, update(LOUNGE).d)

    const outcome = await runSeeded(
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('voiceStateUpdate', (before, after) => console.log(before.channelId, '->', after.channelId))
`,
      update(null),
      cache,
    )

    expect(outcome).toEqual({ outcome: 'completed', result: null, logs: [`${LOUNGE} -> null`] })
  })

  it("compares a member with the bot's own member, as moderation getters do", async () => {
    const OWNER = '567890123456789012'
    const MEMBERS = '623456789012345678'
    const cache = createGatewayCache()
    cache.apply(BOT.id, 0, 'GUILD_CREATE', {
      id: GUILD,
      name: 'Textile',
      owner_id: OWNER,
      roles: [
        { id: GUILD, name: '@everyone', permissions: '0', position: 0 },
        { id: MEMBERS, name: 'Members', permissions: '0', position: 1 },
        { id: MODS, name: 'Mods', permissions: String(1 << 1), position: 2 },
      ],
      channels: [{ id: CHANNEL, type: 0, name: 'general' }],
      // Discord lists the bot's own member in every guild it joins.
      members: [{ user: BOT, roles: [MODS], joined_at: '2026-01-01T00:00:00.000Z' }],
    })

    const outcome = await runSeeded(
      `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('messageCreate', (message) => console.log(
  message.guild.members.me.roles.highest.name,
  message.member.kickable,
))
`,
      {
        t: 'MESSAGE_CREATE',
        d: {
          ...messageData('hi'),
          member: { roles: [MEMBERS], joined_at: '2026-01-01T00:00:00.000Z' },
        },
      },
      cache,
    )

    expect(outcome).toEqual({ outcome: 'completed', result: null, logs: ['Mods true'] })
  })

  it("reads a member's permissions and the guild's roles in the event's guild", async () => {
    const outcome = await runSeeded(
      `
import { Client, PermissionFlagsBits } from 'discord.js'
const client = new Client({ intents: [] })
client.on('messageCreate', (message) => console.log(
  message.guild.name,
  message.guild.roles.cache.map((role) => role.name).sort().join(','),
  message.member.permissions.has(PermissionFlagsBits.ManageMessages),
  message.channel.name,
))
`,
      { t: 'MESSAGE_CREATE', d: { ...messageData('again'), id: '900000000000000002' } },
    )

    expect(outcome).toEqual({
      outcome: 'completed',
      result: null,
      logs: ['Textile @everyone,Mods true general'],
    })
  })
})
