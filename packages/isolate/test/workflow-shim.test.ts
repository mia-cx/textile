import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createRateLimiter, DiscordRest } from '@textile/discord-api/relay'
import { Effect, Redacted } from 'effect'
import { describe, expect, it } from 'vitest'
import { makeBroker, UPLOAD_LIMIT_BYTES } from '../src/broker.ts'
import { prepareScript } from '../src/bundle.ts'
import { type GatewayEvent, makeIsolateHost, type ScheduleTick } from '../src/isolate-host.ts'
import { WORKFLOW_EVENTS } from '../src/workflows.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const USER = { id: '456789012345678901', username: 'mia', discriminator: '0' }
const GUILD = '223456789012345678'
const CHANNEL = '123456789012345678'
const THREAD = '123456789012345679'
const ROLE = '523456789012345678'
/** Any other object an event names: a rule, a sound, a stage, a scheduled event. */
const OTHER = '623456789012345678'
const APPLICATION = '345678901234567890'

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))

/** A plain discord.js bot, as an agent writes it. */
const WORKFLOW = `
import { Client, Events, GatewayIntentBits } from 'discord.js'

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
})

client.on(Events.MessageCreate, async (message) => {
  if (message.content === 'ping') await message.reply('pong')
  if (message.content === 'status') client.user.setPresence({ activities: [{ name: 'tests' }], status: 'idle' })
  if (message.content === 'throw') throw new Error('handler failed')
})

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'hello') return
  await interaction.deferReply()
  await interaction.editReply('hello ' + interaction.options.getString('who'))
  await interaction.followUp('and goodbye')
})

client.login(process.env.DISCORD_TOKEN)

const digest = new Client({ intents: [], schedules: ['0 9 * * *', '30 17 * * 5'] })
digest.on('schedule', async ({ cron, scheduledAt }) => {
  const channel = await digest.channels.fetch('${CHANNEL}')
  await channel.send(cron + ' at ' + scheduledAt.toISOString())
})

const nightly = new Client({ intents: [], schedules: ['0 0 * * *'] })
nightly.on('schedule', async () => {
  const channel = await nightly.channels.fetch('${CHANNEL}')
  await channel.send('nightly')
})
`

const message = (content: string): GatewayEvent => ({
  t: 'MESSAGE_CREATE',
  d: {
    id: '900000000000000001',
    channel_id: CHANNEL,
    guild_id: GUILD,
    author: USER,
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
  },
})

const slashCommand: GatewayEvent = {
  t: 'INTERACTION_CREATE',
  d: {
    id: '700000000000000001',
    application_id: APPLICATION,
    type: 2,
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
    data: {
      id: '800000000000000001',
      name: 'hello',
      type: 1,
      options: [{ name: 'who', type: 3, value: 'world' }],
    },
  },
}

const sentMessage = (content: string) => ({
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

/** Run the workflow once in workerd, recording every request its broker receives. */
const run = async (input: { event: GatewayEvent } | { tick: ScheduleTick } | { probe: true }) => {
  const requests: Array<{ method: string; url: string; auth: string | null; body: unknown }> = []
  const outcome = await makeIsolateHost().run({
    botId: BOT.id,
    queue: BOT.id,
    botUser: BOT,
    modules: await prepareScript(WORKFLOW),
    timeoutMs: 10_000,
    input,
    broker: async (request) => {
      const text = await request.text()
      requests.push({
        method: request.method,
        url: request.url,
        auth: request.headers.get('authorization'),
        body: text === '' ? undefined : JSON.parse(text),
      })
      if (request.url.includes('/callback') || request.url.includes('gateway')) {
        return new Response(null, { status: 204 })
      }
      if (request.method === 'GET') return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD })
      return Response.json(sentMessage((JSON.parse(text) as { content: string }).content))
    },
  })
  return { outcome, requests }
}

describe('the discord.js shim', () => {
  it('reports the events, intents, and schedules a workflow declares', async () => {
    const { outcome } = await run({ probe: true })

    expect(outcome).toEqual({
      outcome: 'completed',
      result: {
        events: ['messageCreate', 'interactionCreate', 'schedule'],
        // Guilds, GuildMessages, and MessageContent.
        intents: 1 | 512 | 32768,
        schedules: ['0 9 * * *', '30 17 * * 5', '0 0 * * *'],
        commands: [],
        route: false,
        settings: [],
      },
      logs: [],
    })
  })

  it('runs a tick on the schedule listeners of the client that declared its cron, with when it was due', async () => {
    const { outcome, requests } = await run({
      tick: { cron: '30 17 * * 5', scheduledAt: '2026-11-06T17:30:00.000Z' },
    })

    expect(outcome.outcome).toBe('completed')
    expect(requests.filter((request) => request.method === 'POST')).toEqual([
      {
        method: 'POST',
        url: `https://discord.com/api/v10/channels/${CHANNEL}/messages`,
        auth: 'Bot textile-broker',
        body: expect.objectContaining({ content: '30 17 * * 5 at 2026-11-06T17:30:00.000Z' }),
      },
    ])
  })

  it('answers a forwarded message with message.reply', async () => {
    const { outcome, requests } = await run({ event: message('ping') })

    expect(outcome.outcome).toBe('completed')
    expect(requests).toEqual([
      {
        method: 'POST',
        url: `https://discord.com/api/v10/channels/${CHANNEL}/messages`,
        auth: 'Bot textile-broker',
        body: expect.objectContaining({
          content: 'pong',
          message_reference: expect.objectContaining({ message_id: '900000000000000001' }),
        }),
      },
    ])
  })

  it('defers, edits, and follows up a slash command through its interaction token', async () => {
    const { outcome, requests } = await run({ event: slashCommand })

    expect(outcome.outcome).toBe('completed')
    expect(requests.map(({ method, url, auth }) => [method, url.split('?')[0], auth])).toEqual([
      [
        'POST',
        'https://discord.com/api/v10/interactions/700000000000000001/interaction-token/callback',
        null,
      ],
      [
        'PATCH',
        `https://discord.com/api/v10/webhooks/${APPLICATION}/interaction-token/messages/%40original`,
        null,
      ],
      ['POST', `https://discord.com/api/v10/webhooks/${APPLICATION}/interaction-token`, null],
    ])
    expect(requests.map((request) => request.body)).toEqual([
      { type: 5, data: expect.anything() },
      expect.objectContaining({ content: 'hello world' }),
      expect.objectContaining({ content: 'and goodbye' }),
    ])
  })

  it('sends setPresence to the Gateway route', async () => {
    const { outcome, requests } = await run({ event: message('status') })

    expect(outcome.outcome).toBe('completed')
    expect(requests).toEqual([
      {
        method: 'POST',
        url: 'https://gateway.textile.internal/',
        auth: null,
        body: {
          op: 3,
          d: { status: 'idle', afk: false, since: null, activities: [{ name: 'tests', type: 0 }] },
        },
      },
    ])
  })

  it('reports a listener that throws', async () => {
    const { outcome } = await run({ event: message('throw') })

    expect(outcome).toEqual({
      outcome: 'threw',
      error: { name: 'Error', message: 'handler failed' },
      logs: [],
    })
  })

  it('throws whenever discord.js makes a collector, and logs why even where the caller catches it', async () => {
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(`
import * as discord from 'discord.js'
const client = new discord.Client({ intents: [] })
const names = []
const makes = async (name, make) => {
  try {
    await make()
  } catch (error) {
    names.push(name + ': ' + error.message.includes('fresh isolate'))
  }
}
client.on('interactionCreate', async (i) => {
  const { channel } = i
  const message = channel.messages._add({ id: '900000000000000001', channel_id: channel.id })
  await makes('awaitMessages', () => channel.awaitMessages())
  await makes('awaitReactions', () => message.awaitReactions())
  await makes('message.awaitMessageComponent', () => message.awaitMessageComponent())
  await makes('channel.awaitMessageComponent', () => channel.awaitMessageComponent())
  await makes('awaitModalSubmit', () => i.awaitModalSubmit({ time: 1_000 }))
  await makes('createMessageCollector', () => channel.createMessageCollector())
  await makes('createReactionCollector', () => message.createReactionCollector())
  await makes('createMessageComponentCollector', () => message.createMessageComponentCollector())
  await makes('InteractionCollector', () => new discord.InteractionCollector(client))
  await makes('a class of its own', () => new (class extends discord.Collector {})(client))
  console.log(names.join())
  await i.awaitModalSubmit({ time: 1_000 })
})
`),
      timeoutMs: 10_000,
      input: { event: slashCommand },
      broker: async () => new Response(null, { status: 404 }),
    })

    const why = expect.stringMatching(/fresh isolate.*its own listener/)
    expect(outcome).toEqual({
      outcome: 'threw',
      error: { name: 'Error', message: why },
      logs: [
        ...Array(10).fill(why),
        [
          'awaitMessages: true',
          'awaitReactions: true',
          'message.awaitMessageComponent: true',
          'channel.awaitMessageComponent: true',
          'awaitModalSubmit: true',
          'createMessageCollector: true',
          'createReactionCollector: true',
          'createMessageComponentCollector: true',
          'InteractionCollector: true',
          'a class of its own: true',
        ].join(),
        why,
      ],
    })
  })

  /** Every event a workflow may listen for, each with a default-options client, as most are written. */
  const LOGGER = `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
for (const name of ${JSON.stringify([...WORKFLOW_EVENTS])}) {
  client.on(name, () => console.log(name))
}
`
  const reaction = {
    user_id: USER.id,
    channel_id: CHANNEL,
    message_id: '900000000000000001',
    guild_id: GUILD,
    emoji: { id: null, name: '👍' },
  }
  const member = { user: USER, roles: [], joined_at: '2026-10-31T00:00:00.000Z' }
  /** A member's voice state in `channel`, or after leaving voice when null. */
  const voiceState = (channel: string | null) => ({
    guild_id: GUILD,
    channel_id: channel,
    user_id: USER.id,
    member,
    session_id: 'voice-session',
    deaf: false,
    mute: false,
    self_deaf: false,
    self_mute: true,
    self_video: false,
    suppress: false,
    request_to_speak_timestamp: null,
  })
  const typing = { channel_id: CHANNEL, user_id: USER.id, timestamp: 1_796_800_000 }
  const at = '2026-10-31T00:00:00.000Z'
  const role = {
    id: ROLE,
    name: 'role',
    color: 0,
    hoist: false,
    position: 1,
    permissions: '0',
    managed: false,
    mentionable: false,
    flags: 0,
  }
  const channel = { id: CHANNEL, guild_id: GUILD, type: 0, name: 'channel', position: 0 }
  const thread = {
    id: THREAD,
    guild_id: GUILD,
    parent_id: CHANNEL,
    type: 11,
    name: 'thread',
    owner_id: USER.id,
    thread_metadata: {
      archived: false,
      auto_archive_duration: 60,
      archive_timestamp: at,
      locked: false,
    },
  }
  const threadMember = { id: THREAD, user_id: USER.id, join_timestamp: at, flags: 0 }
  const stage = {
    id: OTHER,
    guild_id: GUILD,
    channel_id: CHANNEL,
    topic: 'topic',
    privacy_level: 2,
    guild_scheduled_event_id: null,
  }
  const sound = {
    sound_id: OTHER,
    guild_id: GUILD,
    name: 'sound',
    volume: 1,
    emoji_id: null,
    emoji_name: null,
    available: true,
  }
  const invite = { guild_id: GUILD, channel_id: CHANNEL, code: 'code' }
  /** The message a reaction or vote is on. */
  const target = { guild_id: GUILD, channel_id: CHANNEL, message_id: '900000000000000001' }
  const vote = { ...target, user_id: USER.id, answer_id: 1 }
  const scheduledEvent = {
    id: OTHER,
    guild_id: GUILD,
    channel_id: null,
    creator_id: USER.id,
    name: 'event',
    scheduled_start_time: at,
    scheduled_end_time: at,
    privacy_level: 2,
    status: 1,
    entity_type: 3,
    entity_id: null,
    entity_metadata: { location: 'here' },
  }
  const subscriber = { guild_id: GUILD, guild_scheduled_event_id: OTHER, user_id: USER.id }
  const rule = {
    id: OTHER,
    guild_id: GUILD,
    name: 'rule',
    creator_id: USER.id,
    event_type: 1,
    trigger_type: 1,
    trigger_metadata: { keyword_filter: ['word'] },
    actions: [],
    enabled: true,
    exempt_roles: [],
    exempt_channels: [],
  }
  const entitlement = {
    id: OTHER,
    sku_id: OTHER,
    application_id: APPLICATION,
    user_id: USER.id,
    guild_id: null,
    type: 8,
    deleted: false,
    starts_at: null,
    ends_at: null,
    consumed: false,
  }
  const subscription = {
    id: OTHER,
    user_id: USER.id,
    sku_ids: [OTHER],
    entitlement_ids: [OTHER],
    current_period_start: at,
    current_period_end: at,
    status: 0,
    canceled_at: null,
  }
  /** Each event, with a Gateway dispatch that fires it. Several also fire in a direct message. */
  const EVENTS = [
    ['messageCreate', message('hi')],
    ['messageCreate', { t: 'MESSAGE_CREATE', d: { ...message('hi').d, guild_id: undefined } }],
    [
      'messageUpdate',
      {
        t: 'MESSAGE_UPDATE',
        d: { ...message('edited').d, edited_timestamp: '2026-10-31T00:00:02.000Z' },
      },
    ],
    [
      'messageDelete',
      {
        t: 'MESSAGE_DELETE',
        d: { id: '900000000000000001', channel_id: CHANNEL, guild_id: GUILD },
      },
    ],
    [
      'messageDelete',
      { t: 'MESSAGE_DELETE', d: { id: '900000000000000001', channel_id: CHANNEL } },
    ],
    [
      'messageDeleteBulk',
      {
        t: 'MESSAGE_DELETE_BULK',
        d: {
          ids: ['900000000000000001', '900000000000000002'],
          channel_id: CHANNEL,
          guild_id: GUILD,
        },
      },
    ],
    ['messageReactionAdd', { t: 'MESSAGE_REACTION_ADD', d: reaction }],
    ['messageReactionRemove', { t: 'MESSAGE_REACTION_REMOVE', d: reaction }],
    ['messageReactionRemoveAll', { t: 'MESSAGE_REACTION_REMOVE_ALL', d: target }],
    ['messageReactionRemoveEmoji', { t: 'MESSAGE_REACTION_REMOVE_EMOJI', d: reaction }],
    ['messagePollVoteAdd', { t: 'MESSAGE_POLL_VOTE_ADD', d: vote }],
    ['messagePollVoteRemove', { t: 'MESSAGE_POLL_VOTE_REMOVE', d: vote }],
    ['messagePollVoteAdd', { t: 'MESSAGE_POLL_VOTE_ADD', d: { ...vote, guild_id: undefined } }],
    [
      'guildMemberAdd',
      {
        t: 'GUILD_MEMBER_ADD',
        d: { guild_id: GUILD, user: USER, roles: [], joined_at: '2026-10-31T00:00:00.000Z' },
      },
    ],
    [
      'guildMemberUpdate',
      { t: 'GUILD_MEMBER_UPDATE', d: { ...member, guild_id: GUILD, nick: 'nick' } },
    ],
    ['guildMemberRemove', { t: 'GUILD_MEMBER_REMOVE', d: { guild_id: GUILD, user: USER } }],
    ['voiceStateUpdate', { t: 'VOICE_STATE_UPDATE', d: voiceState(CHANNEL) }],
    ['voiceStateUpdate', { t: 'VOICE_STATE_UPDATE', d: voiceState(null) }],
    [
      'voiceChannelEffectSend',
      {
        t: 'VOICE_CHANNEL_EFFECT_SEND',
        d: { guild_id: GUILD, channel_id: CHANNEL, user_id: USER.id, emoji: reaction.emoji },
      },
    ],
    ['typingStart', { t: 'TYPING_START', d: { ...typing, guild_id: GUILD, member } }],
    ['typingStart', { t: 'TYPING_START', d: typing }],
    [
      'guildCreate',
      {
        t: 'GUILD_CREATE',
        d: { id: GUILD, name: 'guild', voice_states: [voiceState(CHANNEL)], members: [member] },
      },
    ],
    ['guildUpdate', { t: 'GUILD_UPDATE', d: { id: GUILD, name: 'renamed' } }],
    ['guildDelete', { t: 'GUILD_DELETE', d: { id: GUILD } }],
    ['guildUnavailable', { t: 'GUILD_DELETE', d: { id: GUILD, unavailable: true } }],
    ['roleCreate', { t: 'GUILD_ROLE_CREATE', d: { guild_id: GUILD, role } }],
    ['roleUpdate', { t: 'GUILD_ROLE_UPDATE', d: { guild_id: GUILD, role } }],
    ['roleDelete', { t: 'GUILD_ROLE_DELETE', d: { guild_id: GUILD, role_id: ROLE } }],
    ['channelCreate', { t: 'CHANNEL_CREATE', d: channel }],
    ['channelUpdate', { t: 'CHANNEL_UPDATE', d: { ...channel, name: 'renamed' } }],
    ['channelDelete', { t: 'CHANNEL_DELETE', d: channel }],
    [
      'channelPinsUpdate',
      {
        t: 'CHANNEL_PINS_UPDATE',
        d: { guild_id: GUILD, channel_id: CHANNEL, last_pin_timestamp: at },
      },
    ],
    ['channelPinsUpdate', { t: 'CHANNEL_PINS_UPDATE', d: { channel_id: CHANNEL } }],
    ['threadCreate', { t: 'THREAD_CREATE', d: { ...thread, newly_created: true } }],
    ['threadUpdate', { t: 'THREAD_UPDATE', d: { ...thread, name: 'renamed' } }],
    [
      'threadDelete',
      { t: 'THREAD_DELETE', d: { id: THREAD, guild_id: GUILD, parent_id: CHANNEL, type: 11 } },
    ],
    [
      'threadListSync',
      { t: 'THREAD_LIST_SYNC', d: { guild_id: GUILD, threads: [thread], members: [threadMember] } },
    ],
    [
      'threadMemberUpdate',
      { t: 'THREAD_MEMBER_UPDATE', d: { ...threadMember, user_id: BOT.id, guild_id: GUILD } },
    ],
    [
      'threadMembersUpdate',
      {
        t: 'THREAD_MEMBERS_UPDATE',
        d: { id: THREAD, guild_id: GUILD, member_count: 1, added_members: [threadMember] },
      },
    ],
    [
      'threadMembersUpdate',
      {
        t: 'THREAD_MEMBERS_UPDATE',
        d: { id: THREAD, guild_id: GUILD, member_count: 0, removed_member_ids: [USER.id] },
      },
    ],
    ['stageInstanceCreate', { t: 'STAGE_INSTANCE_CREATE', d: stage }],
    ['stageInstanceUpdate', { t: 'STAGE_INSTANCE_UPDATE', d: stage }],
    ['stageInstanceDelete', { t: 'STAGE_INSTANCE_DELETE', d: stage }],
    [
      'guildAuditLogEntryCreate',
      {
        t: 'GUILD_AUDIT_LOG_ENTRY_CREATE',
        d: { guild_id: GUILD, id: OTHER, user_id: USER.id, target_id: ROLE, action_type: 30 },
      },
    ],
    ['guildBanAdd', { t: 'GUILD_BAN_ADD', d: { guild_id: GUILD, user: USER } }],
    ['guildBanRemove', { t: 'GUILD_BAN_REMOVE', d: { guild_id: GUILD, user: USER } }],
    ['guildSoundboardSoundCreate', { t: 'GUILD_SOUNDBOARD_SOUND_CREATE', d: sound }],
    ['guildSoundboardSoundUpdate', { t: 'GUILD_SOUNDBOARD_SOUND_UPDATE', d: sound }],
    [
      'guildSoundboardSoundDelete',
      { t: 'GUILD_SOUNDBOARD_SOUND_DELETE', d: { sound_id: OTHER, guild_id: GUILD } },
    ],
    [
      'guildSoundboardSoundsUpdate',
      { t: 'GUILD_SOUNDBOARD_SOUNDS_UPDATE', d: { guild_id: GUILD, soundboard_sounds: [sound] } },
    ],
    ['guildIntegrationsUpdate', { t: 'GUILD_INTEGRATIONS_UPDATE', d: { guild_id: GUILD } }],
    ['webhooksUpdate', { t: 'WEBHOOKS_UPDATE', d: { guild_id: GUILD, channel_id: CHANNEL } }],
    [
      'inviteCreate',
      {
        t: 'INVITE_CREATE',
        d: { ...invite, created_at: at, max_age: 0, max_uses: 0, temporary: false, uses: 0 },
      },
    ],
    ['inviteDelete', { t: 'INVITE_DELETE', d: invite }],
    [
      'presenceUpdate',
      {
        t: 'PRESENCE_UPDATE',
        d: { guild_id: GUILD, user: { id: USER.id }, status: 'online', activities: [] },
      },
    ],
    ['guildScheduledEventCreate', { t: 'GUILD_SCHEDULED_EVENT_CREATE', d: scheduledEvent }],
    ['guildScheduledEventUpdate', { t: 'GUILD_SCHEDULED_EVENT_UPDATE', d: scheduledEvent }],
    ['guildScheduledEventDelete', { t: 'GUILD_SCHEDULED_EVENT_DELETE', d: scheduledEvent }],
    ['guildScheduledEventUserAdd', { t: 'GUILD_SCHEDULED_EVENT_USER_ADD', d: subscriber }],
    ['guildScheduledEventUserRemove', { t: 'GUILD_SCHEDULED_EVENT_USER_REMOVE', d: subscriber }],
    ['autoModerationRuleCreate', { t: 'AUTO_MODERATION_RULE_CREATE', d: rule }],
    ['autoModerationRuleUpdate', { t: 'AUTO_MODERATION_RULE_UPDATE', d: rule }],
    ['autoModerationRuleDelete', { t: 'AUTO_MODERATION_RULE_DELETE', d: rule }],
    [
      'autoModerationActionExecution',
      {
        t: 'AUTO_MODERATION_ACTION_EXECUTION',
        d: {
          guild_id: GUILD,
          action: { type: 1, metadata: {} },
          rule_id: OTHER,
          rule_trigger_type: 1,
          user_id: USER.id,
          channel_id: CHANNEL,
          content: '',
          matched_keyword: 'word',
          matched_content: '',
        },
      },
    ],
    [
      'applicationCommandPermissionsUpdate',
      {
        t: 'APPLICATION_COMMAND_PERMISSIONS_UPDATE',
        d: { id: OTHER, application_id: APPLICATION, guild_id: GUILD, permissions: [] },
      },
    ],
    ['entitlementCreate', { t: 'ENTITLEMENT_CREATE', d: entitlement }],
    ['entitlementUpdate', { t: 'ENTITLEMENT_UPDATE', d: entitlement }],
    ['entitlementDelete', { t: 'ENTITLEMENT_DELETE', d: entitlement }],
    ['subscriptionCreate', { t: 'SUBSCRIPTION_CREATE', d: subscription }],
    ['subscriptionUpdate', { t: 'SUBSCRIPTION_UPDATE', d: subscription }],
    ['subscriptionDelete', { t: 'SUBSCRIPTION_DELETE', d: subscription }],
    ['userUpdate', { t: 'USER_UPDATE', d: { ...BOT, username: 'renamed' } }],
    ['interactionCreate', slashCommand],
  ] as const

  it('has a dispatch for every event a workflow may listen for', () => {
    expect(new Set(EVENTS.map(([name]) => name))).toEqual(WORKFLOW_EVENTS)
  })

  it.each(EVENTS)('delivers %s with no cache and default options (%#)', async (name, event) => {
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(LOGGER),
      timeoutMs: 10_000,
      input: { event: event as GatewayEvent },
      broker: async () => new Response(null, { status: 404 }),
    })

    expect(outcome).toEqual({ outcome: 'completed', result: null, logs: [name] })
  })

  it("delivers userUpdate when the bot's profile was read after the update", async () => {
    const renamed = { ...BOT, username: 'renamed' }
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      // Read over REST, with a field the Gateway update leaves out.
      botUser: { ...renamed, banner: null },
      modules: await prepareScript(`
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('userUpdate', (before, after) => console.log(before.id, after.username, client.user.username))
`),
      timeoutMs: 10_000,
      input: { event: { t: 'USER_UPDATE', d: renamed } },
      broker: async () => new Response(null, { status: 404 }),
    })

    expect(outcome).toEqual({
      outcome: 'completed',
      result: null,
      logs: [`${BOT.id} renamed renamed`],
    })
  })

  it("hands a new guild's voice states, threads as threads, and what was deleted", async () => {
    const modules = await prepareScript(`
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('guildCreate', (guild) =>
  console.log(guild.id, guild.voiceStates.cache.map((state) => state.member.id + ' in ' + state.channelId).join()))
client.on('threadUpdate', (before, after) => console.log(before.isThread(), after.isThread(), after.name))
client.on('threadMembersUpdate', (added, removed, thread) => console.log(thread.isThread(), [...added.keys(), ...removed.keys()].join()))
client.on('roleDelete', (role) => console.log(role.id, role.guild.id))
client.on('channelDelete', (channel) => console.log(channel.id, channel.name))
`)
    const logsOf = async (event: GatewayEvent) =>
      (
        await makeIsolateHost().run({
          botId: BOT.id,
          queue: BOT.id,
          botUser: BOT,
          modules,
          timeoutMs: 10_000,
          input: { event },
          broker: async () => new Response(null, { status: 404 }),
        })
      ).logs

    // After a new session, each guild's voice states settle sessions whose leave was missed.
    expect(
      await logsOf({
        t: 'GUILD_CREATE',
        d: { id: GUILD, name: 'guild', voice_states: [voiceState(CHANNEL)], members: [member] },
      }),
    ).toEqual([`${GUILD} ${USER.id} in ${CHANNEL}`])
    expect(await logsOf({ t: 'THREAD_UPDATE', d: { ...thread, name: 'renamed' } })).toEqual([
      'true true renamed',
    ])
    expect(
      await logsOf({
        t: 'THREAD_MEMBERS_UPDATE',
        d: { id: THREAD, guild_id: GUILD, member_count: 0, removed_member_ids: [USER.id] },
      }),
    ).toEqual([`true ${USER.id}`])
    expect(await logsOf({ t: 'GUILD_ROLE_DELETE', d: { guild_id: GUILD, role_id: ROLE } })).toEqual(
      [`${ROLE} ${GUILD}`],
    )
    expect(await logsOf({ t: 'CHANNEL_DELETE', d: channel })).toEqual([`${CHANNEL} channel`])
  })

  it("hands voice states the channel's ID to fetch, and typing its user, channel and time", async () => {
    const host = makeIsolateHost()
    const modules = await prepareScript(`
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('voiceStateUpdate', async (before, after) => {
  const channel = after.channelId === null ? null : await client.channels.fetch(after.channelId)
  console.log(before.channelId, after.channel, channel?.type ?? null, channel?.topic ?? null, after.selfMute, after.member.user.username)
})
client.on('typingStart', (typing) =>
  console.log(typing.user.id, typing.channel.id, typing.startedTimestamp, typing.inGuild()))
`)
    const run = (event: GatewayEvent) =>
      host.run({
        botId: BOT.id,
        queue: BOT.id,
        botUser: BOT,
        modules,
        timeoutMs: 10_000,
        input: { event },
        // The channel the member joined is a stage.
        broker: async () =>
          Response.json({ id: CHANNEL, guild_id: GUILD, type: 13, name: 'stage', topic: 'Q&A' }),
      })

    // An isolate keeps no cache, so the state before is always empty: track sessions in KV. The
    // channel is fetched, so a stage comes back as one (type 13), never a voice stand-in.
    expect((await run({ t: 'VOICE_STATE_UPDATE', d: voiceState(CHANNEL) })).logs).toEqual([
      'null null 13 Q&A true mia',
    ])
    expect((await run({ t: 'VOICE_STATE_UPDATE', d: voiceState(null) })).logs).toEqual([
      'null null null null true mia',
    ])
    expect(
      (await run({ t: 'TYPING_START', d: { ...typing, guild_id: GUILD, member } })).logs,
    ).toEqual([`${USER.id} ${CHANNEL} 1796800000000 true`])
  })

  it("reads a reaction's custom emoji", async () => {
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(`
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('messageReactionAdd', (reaction) => console.log(reaction.emoji.id, reaction.emoji.name))
`),
      timeoutMs: 10_000,
      input: {
        event: {
          t: 'MESSAGE_REACTION_ADD',
          d: { ...reaction, emoji: { id: '567890123456789012', name: 'textile' } },
        },
      },
      broker: async () => new Response(null, { status: 404 }),
    })

    expect(outcome).toEqual({
      outcome: 'completed',
      result: null,
      logs: ['567890123456789012 textile'],
    })
  })

  /** Fetches the DM channel of each event, as the partial-object guidance says to. */
  const DM_FETCHER = `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })
client.on('messageDelete', (message) => message.channel.fetch())
client.on('messageReactionAdd', (reaction) => reaction.message.channel.fetch())
`
  const dmReaction = (userId: string) => ({
    t: 'MESSAGE_REACTION_ADD',
    d: {
      user_id: userId,
      channel_id: CHANNEL,
      message_id: '900000000000000001',
      emoji: { id: null, name: '👍' },
    },
  })
  it.each([
    [
      'a deleted DM, which names nobody',
      { t: 'MESSAGE_DELETE', d: { id: '900000000000000001', channel_id: CHANNEL } },
      `GET https://discord.com/api/v10/channels/${CHANNEL}`,
    ],
    [
      "the bot's own DM reaction",
      dmReaction(BOT.id),
      `GET https://discord.com/api/v10/channels/${CHANNEL}`,
    ],
    [
      "a user's DM reaction",
      dmReaction(USER.id),
      'POST https://discord.com/api/v10/users/@me/channels',
    ],
  ])('fetches the DM channel of %s by the route Discord needs', async (_, event, request) => {
    const requests: string[] = []
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(DM_FETCHER),
      timeoutMs: 10_000,
      input: { event: event as GatewayEvent },
      broker: async (incoming) => {
        requests.push(`${incoming.method} ${incoming.url}`)
        return Response.json({ id: CHANNEL, type: 1, recipients: [USER] })
      },
    })

    expect(outcome.outcome).toBe('completed')
    expect(requests).toEqual([request])
  })
})

describe('interactions', () => {
  /** A shop, as a levelling bot writes it: slash commands, components, and a modal. */
  const SHOP = `
import { ButtonStyle, Client, ContainerBuilder, Events, MessageFlags, ModalBuilder, TextInputStyle } from 'discord.js'

const client = new Client({ intents: [] })
const shop = () =>
  new ContainerBuilder()
    .addTextDisplayComponents((text) => text.setContent('# Shop'))
    .addSectionComponents((section) =>
      section
        .addTextDisplayComponents((text) => text.setContent('Sword'))
        .setButtonAccessory((button) => button.setCustomId('buy').setLabel('Buy').setStyle(ButtonStyle.Primary)),
    )

client.on(Events.InteractionCreate, async (interaction) => {
  const { channel, guildId, type, user } = interaction
  const recipients = channel.recipients?.map((recipient) => recipient.id) ?? [channel.recipient?.id]
  console.log(type, guildId, channel.id, channel.type, 'to [' + recipients.join() + ']', user.id)
  if (interaction.isAutocomplete()) {
    await interaction.respond([{ name: 'Sword', value: interaction.options.getFocused() + 'ord' }])
  } else if (interaction.isChatInputCommand() && interaction.commandName === 'shop') {
    await interaction.reply({ flags: MessageFlags.IsComponentsV2, components: [shop()] })
  } else if (interaction.isChatInputCommand()) {
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId('redeem')
        .setTitle('Redeem')
        .addLabelComponents((label) =>
          label.setLabel('Code').setTextInputComponent((input) => input.setCustomId('code').setStyle(TextInputStyle.Short)),
        ),
    )
  } else if (interaction.isButton()) {
    await interaction.deferUpdate()
    await interaction.followUp({ content: 'bought', flags: MessageFlags.Ephemeral })
  } else if (interaction.isStringSelectMenu()) {
    await interaction.update({ flags: MessageFlags.IsComponentsV2, components: [shop()] })
  } else if (interaction.isUserSelectMenu()) {
    await interaction.reply({ content: interaction.users.map((user) => user.id).join(), flags: MessageFlags.Ephemeral })
  } else if (interaction.isMentionableSelectMenu()) {
    await interaction.reply([...interaction.users.keys(), ...interaction.roles.keys()].join())
  } else if (interaction.isRoleSelectMenu()) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    await interaction.editReply(interaction.roles.map((role) => role.id).join())
  } else if (interaction.isChannelSelectMenu()) {
    await interaction.reply(interaction.channels.map((channel) => channel.id).join())
  } else if (interaction.isModalSubmit()) {
    await interaction.reply(interaction.fields.getTextInputValue('code'))
  }
})
`
  const DM = '133456789012345678'
  /** A guild that installed the bot, and one where only the user installed it. */
  const ELSEWHERE = '233456789012345678'
  const member = { user: USER, roles: [], permissions: '0', joined_at: '2026-10-31T00:00:00.000Z' }
  /**
   * Where an interaction came from, as Discord describes it: a guild, the bot's DM, and a user
   * install in a group DM and in a guild without the bot.
   */
  const CONTEXTS = {
    guild: {
      guild_id: GUILD,
      channel_id: CHANNEL,
      channel: { id: CHANNEL, type: 0, guild_id: GUILD },
      member,
      context: 0,
      authorizing_integration_owners: { '0': GUILD },
    },
    dm: {
      channel_id: DM,
      channel: { id: DM, type: 1, recipients: [USER] },
      user: USER,
      context: 1,
      authorizing_integration_owners: { '1': USER.id },
    },
    'DM whose channel comes without recipients': {
      channel_id: DM,
      channel: { id: DM, type: 1 },
      user: USER,
      context: 1,
      authorizing_integration_owners: { '1': USER.id },
    },
    'user install in a group DM': {
      channel_id: DM,
      channel: { id: DM, type: 3, recipients: [USER, { ...USER, id: OTHER }] },
      user: USER,
      context: 2,
      authorizing_integration_owners: { '1': USER.id },
    },
    'group DM whose channel comes without recipients': {
      channel_id: DM,
      channel: { id: DM, type: 3 },
      user: USER,
      context: 2,
      authorizing_integration_owners: { '1': USER.id },
    },
    'user install in a guild without the bot': {
      guild_id: ELSEWHERE,
      guild: { id: ELSEWHERE, locale: 'en-US', features: [] },
      channel_id: CHANNEL,
      channel: { id: CHANNEL, type: 0, guild_id: ELSEWHERE },
      member,
      context: 0,
      authorizing_integration_owners: { '1': USER.id },
    },
  }
  /**
   * Who a run sees its channel go to: a DM's user, even when Discord leaves them out, and in a
   * group DM only the members Discord names.
   */
  const recipientsOf = (channel: { type: number; recipients?: ReadonlyArray<{ id: string }> }) =>
    channel.type === 1 ? USER.id : (channel.recipients ?? []).map(({ id }) => id).join()
  /** The message a component is on: the shop, in Components v2. */
  const shopMessage = (channelId: string) => ({
    ...sentMessage(''),
    channel_id: channelId,
    flags: 1 << 15,
    components: [{ type: 17, id: 1, components: [{ type: 10, id: 2, content: '# Shop' }] }],
  })
  const role = { id: ROLE, name: 'role', color: 0, hoist: false, position: 1, permissions: '0' }
  const component = (data: Record<string, unknown>) => ({ type: 3, data })
  /** Each interaction, with how the workflow answers it. */
  const INTERACTIONS = [
    [
      'a slash command, with a Components v2 reply',
      { type: 2, data: { id: OTHER, name: 'shop', type: 1 } },
    ],
    ['a slash command, with a modal', { type: 2, data: { id: OTHER, name: 'redeem', type: 1 } }],
    [
      'autocomplete',
      {
        type: 4,
        data: {
          id: OTHER,
          name: 'buy',
          type: 1,
          options: [{ name: 'item', type: 3, value: 'sw', focused: true }],
        },
      },
    ],
    ['a button', component({ custom_id: 'buy', component_type: 2 })],
    ['a string select', component({ custom_id: 'item', component_type: 3, values: ['sword'] })],
    [
      'a user select',
      component({
        custom_id: 'gift',
        component_type: 5,
        values: [USER.id],
        resolved: { users: { [USER.id]: USER } },
      }),
    ],
    [
      'a mentionable select',
      component({
        custom_id: 'mention',
        component_type: 7,
        values: [USER.id, ROLE],
        resolved: { users: { [USER.id]: USER }, roles: { [ROLE]: role } },
      }),
    ],
    [
      'a role select',
      component({
        custom_id: 'role',
        component_type: 6,
        values: [ROLE],
        resolved: { roles: { [ROLE]: role } },
      }),
    ],
    [
      'a channel select',
      component({
        custom_id: 'channel',
        component_type: 8,
        values: [CHANNEL],
        resolved: { channels: { [CHANNEL]: { id: CHANNEL, type: 0, permissions: '0' } } },
      }),
    ],
    [
      'a modal submit',
      {
        type: 5,
        data: {
          custom_id: 'redeem',
          components: [
            { type: 18, id: 1, component: { type: 4, id: 2, custom_id: 'code', value: 'ABC' } },
          ],
        },
      },
    ],
  ] as const
  const callback = '/interactions/700000000000000001/interaction-token/callback'
  const webhook = `/webhooks/${APPLICATION}/interaction-token`
  /** What the broker replays for each, in order: method, route, and the body's telling fields. */
  const ANSWERS: Record<string, ReadonlyArray<readonly [string, string, unknown]>> = {
    'a slash command, with a Components v2 reply': [
      [
        'POST',
        callback,
        {
          type: 4,
          data: expect.objectContaining({
            flags: 1 << 15,
            components: [expect.objectContaining({ type: 17 })],
          }),
        },
      ],
    ],
    'a slash command, with a modal': [
      [
        'POST',
        callback,
        {
          type: 9,
          data: expect.objectContaining({
            custom_id: 'redeem',
            components: [expect.objectContaining({ type: 18 })],
          }),
        },
      ],
    ],
    autocomplete: [
      ['POST', callback, { type: 8, data: { choices: [{ name: 'Sword', value: 'sword' }] } }],
    ],
    'a button': [
      ['POST', callback, { type: 6 }],
      ['POST', webhook, expect.objectContaining({ content: 'bought', flags: 64 })],
    ],
    'a string select': [
      [
        'POST',
        callback,
        {
          type: 7,
          data: expect.objectContaining({ components: [expect.objectContaining({ type: 17 })] }),
        },
      ],
    ],
    'a user select': [
      [
        'POST',
        callback,
        { type: 4, data: expect.objectContaining({ content: USER.id, flags: 64 }) },
      ],
    ],
    'a mentionable select': [
      [
        'POST',
        callback,
        { type: 4, data: expect.objectContaining({ content: `${USER.id},${ROLE}` }) },
      ],
    ],
    'a role select': [
      ['POST', callback, { type: 5, data: expect.objectContaining({ flags: 64 }) }],
      ['PATCH', `${webhook}/messages/%40original`, expect.objectContaining({ content: ROLE })],
    ],
    'a channel select': [
      ['POST', callback, { type: 4, data: expect.objectContaining({ content: CHANNEL }) }],
    ],
    'a modal submit': [
      ['POST', callback, { type: 4, data: expect.objectContaining({ content: 'ABC' }) }],
    ],
  }

  const cases = Object.entries(CONTEXTS).flatMap(([where, context]) =>
    INTERACTIONS.map(([what, interaction]) => [what, where, context, interaction] as const),
  )
  it.each(cases)('answers %s in a %s through the broker', async (what, _, context, interaction) => {
    const calls: Array<readonly [string, string, unknown]> = []
    const denied: string[] = []
    const broker = makeBroker({
      operations: catalog.all,
      grants: { operations: [], families: ['interaction', 'webhook'], hosts: [] },
      interaction: {
        id: '700000000000000001',
        applicationId: APPLICATION,
        token: 'interaction-token',
      },
      discord: (call) => {
        // An interaction's own token is its credential: the bot's never goes with it.
        if (call.auth !== false) return Effect.die('replayed with the bot token')
        calls.push([call.method, call.route, call.body])
        return Effect.succeed(
          call.route.endsWith('/callback')
            ? new ArrayBuffer(0)
            : { ...sentMessage(''), content: (call.body as { content: string }).content },
        )
      },
      onDenied: ({ reason }) => denied.push(reason),
    })
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(SHOP),
      timeoutMs: 10_000,
      input: {
        event: {
          t: 'INTERACTION_CREATE',
          d: {
            id: '700000000000000001',
            application_id: APPLICATION,
            token: 'interaction-token',
            version: 1,
            app_permissions: '0',
            locale: 'en-US',
            entitlements: [],
            ...context,
            ...interaction,
            ...(interaction.type === 3 ? { message: shopMessage(context.channel_id) } : {}),
          },
        },
      },
      broker,
    })

    expect(denied).toEqual([])
    expect(outcome).toEqual({
      outcome: 'completed',
      result: null,
      logs: [
        `${interaction.type} ${'guild_id' in context ? context.guild_id : null} ${context.channel_id} ${context.channel.type} to [${recipientsOf(context.channel)}] ${USER.id}`,
      ],
    })
    expect(calls).toEqual(ANSWERS[what])
  })
})

describe("a workflow's fetch handler", () => {
  /** A webhook relay with no Gateway listeners: it posts what it receives and echoes it back. */
  const WEBHOOK = `
import { Client } from 'discord.js'
const client = new Client({ intents: [] })

export default {
  async fetch(request) {
    const body = new Uint8Array(await request.arrayBuffer())
    const channel = await client.channels.fetch('${CHANNEL}')
    const from = new URL(request.url).searchParams.get('from')
    await channel.send(\`\${body.length} bytes from \${from}, signed \${request.headers.get('x-signature')}, as \${client.user.username}\`)
    return new Response(body, { status: 201, headers: { 'content-type': 'application/octet-stream' } })
  },
}
`

  it('is reported by the probe, with no listeners needed', async () => {
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(WEBHOOK),
      timeoutMs: 10_000,
      input: { probe: true },
      broker: async () => new Response(null, { status: 403 }),
    })

    expect(outcome).toEqual({
      outcome: 'completed',
      result: { schedules: [], commands: [], events: [], intents: 0, route: true, settings: [] },
      logs: [],
    })
  })

  it('receives the exact bytes sent, calls Discord, and answers with its status and body', async () => {
    // Not valid UTF-8, so a text round trip would change it.
    const bytes = Buffer.from([0xff, 0x00, 0xfe, 0x7b])
    const requests: string[] = []
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(WEBHOOK),
      timeoutMs: 10_000,
      input: {
        request: {
          method: 'POST',
          url: `https://relay.test/workflows/${BOT.id}/webhook?from=ci`,
          headers: [['x-signature', 'sig']],
          body: bytes.toString('base64'),
        },
      },
      broker: async (incoming) => {
        const body = incoming.method === 'POST' ? await incoming.text() : ''
        requests.push(`${incoming.method} ${incoming.url} ${body}`)
        return incoming.method === 'GET'
          ? Response.json({ id: CHANNEL, type: 0, guild_id: GUILD })
          : Response.json(sentMessage('ok'))
      },
    })

    expect(outcome).toEqual({
      outcome: 'completed',
      result: {
        status: 201,
        contentType: 'application/octet-stream',
        body: bytes.toString('base64'),
      },
      logs: [],
    })
    expect(requests).toEqual([
      `GET https://discord.com/api/v10/channels/${CHANNEL} `,
      expect.stringContaining(
        `POST https://discord.com/api/v10/channels/${CHANNEL}/messages {"content":"4 bytes from ci, signed sig, as textile"`,
      ),
    ])
  })
})

describe('attachments', () => {
  /** Sends files from memory, a URL, or a path, as the slash command's `what` option asks. */
  const UPLOADER = `
import { AttachmentBuilder, Client } from 'discord.js'
const client = new Client({ intents: [] })

client.on('interactionCreate', async (interaction) => {
  try {
    switch (interaction.options.getString('what')) {
      case 'memory': {
        await interaction.reply({
          content: 'from a Buffer',
          files: [new AttachmentBuilder(Buffer.from('png bytes'), { name: 'chart.png', description: 'A chart' })],
        })
        await interaction.editReply({ files: [new AttachmentBuilder(new Uint8Array([1, 2, 3]), { name: 'data.bin' })] })
        await interaction.followUp({ files: [new File(['log line'], 'run.log', { type: 'text/plain' })] })
        await interaction.channel.send({ files: [{ attachment: new Blob(['csv,row']), name: 'export.csv' }] })
        break
      }
      case 'sticker':
        const guild = await client.guilds.fetch({ guild: interaction.guildId, force: true })
        await guild.stickers.create({ file: Buffer.from('apng'), name: 'wave', tags: 'wave' })
        break
      case 'granted':
        await interaction.reply({ files: ['https://images.test/cat.png?sig=secret'] })
        break
      case 'ungranted':
        await interaction.reply({ files: ['https://elsewhere.test/cat.png?sig=secret'] })
        break
      case 'huge-url':
        await interaction.reply({ files: ['https://images.test/huge.png?sig=secret'] })
        break
      case 'missing-url':
        await interaction.reply({ files: ['https://images.test/missing.png'] })
        break
      case 'path':
        await interaction.reply({ files: ['./secrets.txt'] })
        break
      case 'huge':
        await interaction.reply({ files: [new AttachmentBuilder(Buffer.alloc(${UPLOAD_LIMIT_BYTES} + 1), { name: 'huge.bin' })] })
        break
    }
  } catch (error) {
    console.log(error.message)
  }
})
`

  const upload = (what: string): GatewayEvent => ({
    ...slashCommand,
    d: {
      ...(slashCommand.d as Record<string, unknown>),
      data: {
        id: '800000000000000002',
        name: 'upload',
        type: 1,
        options: [{ name: 'what', type: 3, value: what }],
      },
    },
  })

  type Part = {
    readonly name: string
    readonly filename?: string
    readonly type?: string
    readonly text: string
  }

  /** Run the uploader through the real broker and @discordjs/rest, recording what reaches Discord. */
  const send = async (what: string) => {
    const received: Array<{ method: string; path: string; parts: ReadonlyArray<Part> }> = []
    const denied: string[] = []
    const limiter = createRateLimiter(
      { timeoutMs: 10_000, retries: 0, maxRateLimitWaitMs: 1_000 },
      async (input, init) => {
        const request = new Request(input, init)
        const path = new URL(request.url).pathname
        const form = request.headers.get('content-type')?.startsWith('multipart/form-data')
          ? await request.formData()
          : undefined
        const parts: Part[] = []
        for (const [name, value] of form ?? []) {
          parts.push(
            typeof value === 'string'
              ? { name, text: value }
              : { name, filename: value.name, type: value.type, text: await value.text() },
          )
        }
        received.push({ method: request.method, path, parts })
        if (path.endsWith('/callback')) return new Response(null, { status: 204 })
        if (request.method === 'GET') {
          return Response.json({ id: GUILD, name: 'guild', roles: [], emojis: [], features: [] })
        }
        return Response.json(
          path.endsWith('/stickers')
            ? { id: OTHER, name: 'wave', tags: 'wave', type: 2, format_type: 1, guild_id: GUILD }
            : sentMessage(''),
        )
      },
    )
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(UPLOADER),
      timeoutMs: 10_000,
      input: { event: upload(what) },
      broker: makeBroker({
        operations: catalog.all,
        grants: {
          operations: ['create_message', 'get_guild', 'create_guild_sticker'],
          families: ['interaction', 'webhook'],
          hosts: ['images.test'],
        },
        interaction: {
          id: '700000000000000001',
          applicationId: APPLICATION,
          token: 'interaction-token',
        },
        discord: (call) =>
          Effect.flatMap(DiscordRest, (rest) => rest.request(call)).pipe(
            Effect.provide(DiscordRest.shared(Redacted.make('bot-token'), limiter)),
          ),
        egress: async (request) => {
          // Streamed, with no Content-Length to check first.
          const huge = new Blob([Buffer.alloc(UPLOAD_LIMIT_BYTES + 1)]).stream()
          if (request.url.includes('missing')) return new Response(huge, { status: 404 })
          return new Response(request.url.includes('huge') ? huge : 'cat bytes', {
            headers: { 'content-type': 'image/png' },
          })
        },
        onDenied: ({ reason }) => denied.push(reason),
      }),
    })
    limiter.close()
    return { outcome, received, denied }
  }

  const payload = (parts: ReadonlyArray<Part>) =>
    JSON.parse(parts.find((part) => part.name === 'payload_json')?.text ?? 'null') as unknown

  it('sends Buffer, Uint8Array, File, and Blob attachments to Discord as multipart', async () => {
    const { outcome, received, denied } = await send('memory')

    expect(denied).toEqual([])
    expect(outcome).toEqual({ outcome: 'completed', result: null, logs: [] })
    const webhook = `/api/v10/webhooks/${APPLICATION}/interaction-token`
    expect(received.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/v10/interactions/700000000000000001/interaction-token/callback',
      `PATCH ${webhook}/messages/%40original`,
      `POST ${webhook}`,
      `POST /api/v10/channels/${CHANNEL}/messages`,
    ])
    const [reply, edit, followUp, sent] = received.map(({ parts }) => parts)
    expect(reply?.[0]).toEqual({
      name: 'files[0]',
      filename: 'chart.png',
      type: expect.any(String),
      text: 'png bytes',
    })
    expect(payload(reply ?? [])).toEqual({
      type: 4,
      data: expect.objectContaining({
        content: 'from a Buffer',
        attachments: [expect.objectContaining({ id: '0', description: 'A chart' })],
      }),
    })
    expect(edit?.[0]).toEqual(
      expect.objectContaining({
        name: 'files[0]',
        filename: 'data.bin',
        text: '\u0001\u0002\u0003',
      }),
    )
    expect(payload(edit ?? [])).toEqual(
      expect.objectContaining({ attachments: [expect.objectContaining({ id: '0' })] }),
    )
    expect(followUp?.[0]).toEqual(
      expect.objectContaining({ name: 'files[0]', filename: 'run.log', text: 'log line' }),
    )
    expect(sent?.[0]).toEqual(
      expect.objectContaining({ name: 'files[0]', filename: 'export.csv', text: 'csv,row' }),
    )
  })

  it('creates a sticker with its form fields beside the file', async () => {
    const { outcome, received, denied } = await send('sticker')

    expect(denied).toEqual([])
    expect(outcome.logs).toEqual([])
    expect(received).toEqual([
      { method: 'GET', path: `/api/v10/guilds/${GUILD}`, parts: [] },
      {
        method: 'POST',
        path: `/api/v10/guilds/${GUILD}/stickers`,
        parts: [
          { name: 'file', filename: 'file.jpg', type: expect.any(String), text: 'apng' },
          { name: 'name', text: 'wave' },
          { name: 'tags', text: 'wave' },
          { name: 'description', text: '' },
        ],
      },
    ])
  })

  it('fetches a URL attachment from a granted host and names it without the query', async () => {
    const { outcome, received, denied } = await send('granted')

    expect(denied).toEqual([])
    expect(outcome.logs).toEqual([])
    expect(received.map(({ parts }) => parts[0])).toEqual([
      { name: 'files[0]', filename: 'cat.png', type: 'image/png', text: 'cat bytes' },
    ])
  })

  it.each([
    [
      'an ungranted host',
      'ungranted',
      /^Couldn't fetch the attachment https:\/\/elsewhere\.test\/cat\.png: [^?]*Host elsewhere\.test is not granted[^?]*$/,
    ],
    [
      'a URL download over the limit',
      'huge-url',
      /^The attachment https:\/\/images\.test\/huge\.png exceeds Textile's 10 MiB upload limit\.$/,
    ],
    [
      'a URL whose host answers with a large error page',
      'missing-url',
      /^Couldn't fetch the attachment https:\/\/images\.test\/missing\.png: HTTP 404$/,
    ],
    ['a local path', 'path', /^Workflows have no files, so \.\/secrets\.txt can't be attached\./],
    ['an upload over the limit', 'huge', /The upload exceeds Textile's 10 MiB request limit/],
  ])('refuses %s, and Discord receives nothing', async (_, what, error) => {
    const { outcome, received } = await send(what)

    expect(outcome).toEqual({
      outcome: 'completed',
      result: null,
      logs: [expect.stringMatching(error)],
    })
    expect(received).toEqual([])
  })
})
