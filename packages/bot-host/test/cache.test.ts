import { describe, expect, it } from 'vitest'
import { createGatewayCache } from '../src/cache.ts'

const BOT = '345678901234567890'
const GUILD = '223456789012345678'
const CHANNEL = '123456789012345678'
const USER = { id: '456789012345678901', username: 'mia' }
const LOUNGE = '133456789012345678'
const STAGE = '143456789012345678'

const guildCreate = {
  id: GUILD,
  name: 'Textile',
  owner_id: USER.id,
  roles: [{ id: GUILD, name: '@everyone', permissions: '0', position: 0 }],
  channels: [
    { id: CHANNEL, type: 0, name: 'general' },
    { id: LOUNGE, type: 2, name: 'lounge' },
    { id: STAGE, type: 13, name: 'stage' },
  ],
  members: [],
  voice_states: [{ user_id: USER.id, channel_id: LOUNGE, session_id: 'session', self_mute: false }],
}
/** USER's voice state update into `channelId`, or out of voice when null. */
const voiceUpdate = (channelId: string | null) => ({
  guild_id: GUILD,
  user_id: USER.id,
  channel_id: channelId,
  session_id: 'session',
  self_mute: false,
  member: { user: USER, roles: [], joined_at: '2026-01-01T00:00:00.000Z' },
})
const messageId = (id: number) => String(900000000000000000n + BigInt(id))
const message = (id: number, content: string) => ({
  id: messageId(id),
  channel_id: CHANNEL,
  guild_id: GUILD,
  author: USER,
  content,
})
/** The message a delete of message `id` finds cached, or undefined. */
const deleted = (cache: ReturnType<typeof createGatewayCache>, id: number) =>
  cache.apply(BOT, 0, 'MESSAGE_DELETE', {
    id: messageId(id),
    channel_id: CHANNEL,
    guild_id: GUILD,
  })?.message?.content

describe("a bot's Gateway cache", () => {
  it('stays within its memory bound by evicting the least recent messages before its guilds', async () => {
    const maxBytes = 4_000
    const cache = createGatewayCache({ maxBytes, messagesPerChannel: 1_000 })
    cache.apply(BOT, 0, 'GUILD_CREATE', guildCreate)

    for (let id = 1; id <= 100; id += 1) {
      cache.apply(BOT, 0, 'MESSAGE_CREATE', message(id, `message ${id} `.padEnd(100, '.')))
    }

    expect(cache.bytes(BOT)).toBeLessThanOrEqual(maxBytes)
    expect(deleted(cache, 1)).toBeUndefined()
    expect(deleted(cache, 100)).toMatch(/^message 100 /)
    // The guild outlasts the messages.
    expect(cache.apply(BOT, 0, 'MESSAGE_CREATE', message(101, 'new'))?.channel?.name).toBe(
      'general',
    )
  })

  it("keeps only each channel's most recent messages", async () => {
    const cache = createGatewayCache({ messagesPerChannel: 2 })
    for (const id of [1, 2, 3]) cache.apply(BOT, 0, 'MESSAGE_CREATE', message(id, `m${id}`))

    expect([1, 2, 3].map((id) => deleted(cache, id))).toEqual([undefined, 'm2', 'm3'])
  })

  it('hands each voice state update the state it changes, kept from the guild until the member leaves', async () => {
    const cache = createGatewayCache()
    cache.apply(BOT, 0, 'GUILD_CREATE', guildCreate)
    const before = (channelId: string | null) =>
      cache.apply(BOT, 0, 'VOICE_STATE_UPDATE', voiceUpdate(channelId))?.voiceState?.channel_id

    expect([before(STAGE), before(null), before(LOUNGE)]).toEqual([LOUNGE, STAGE, undefined])
  })

  it('keeps the voice states a resumed shard sees before any GUILD_CREATE, until the shard starts a new session', async () => {
    const cache = createGatewayCache()
    cache.apply(BOT, 0, 'RESUMED', {})
    cache.apply(BOT, 0, 'VOICE_STATE_UPDATE', voiceUpdate(LOUNGE))

    const left = cache.apply(BOT, 0, 'VOICE_STATE_UPDATE', voiceUpdate(null))
    cache.apply(BOT, 0, 'VOICE_STATE_UPDATE', voiceUpdate(STAGE))
    cache.apply(BOT, 0, 'READY', { guilds: [] })

    expect(left?.voiceState?.channel_id).toBe(LOUNGE)
    expect(cache.bytes(BOT)).toBe(0)
  })

  it('stays within its memory bound with voice states in guilds it never cached', async () => {
    const maxBytes = 2_000
    const cache = createGatewayCache({ maxBytes })

    for (let guild = 1; guild <= 100; guild += 1) {
      cache.apply(BOT, 0, 'VOICE_STATE_UPDATE', {
        ...voiceUpdate(LOUNGE),
        guild_id: String(300000000000000000n + BigInt(guild)),
        member: undefined,
      })
    }

    expect(cache.bytes(BOT)).toBeLessThanOrEqual(maxBytes)
  })

  it("forgets a shard's guilds when it starts a new session", async () => {
    const cache = createGatewayCache()
    cache.apply(BOT, 0, 'GUILD_CREATE', guildCreate)
    cache.apply(BOT, 0, 'MESSAGE_CREATE', message(1, 'kept until the session ends'))
    cache.apply(BOT, 0, 'VOICE_STATE_UPDATE', voiceUpdate(STAGE))

    cache.apply(BOT, 0, 'READY', { guilds: [{ id: GUILD, unavailable: true }] })

    expect(deleted(cache, 1)).toBeUndefined()
    expect(cache.bytes(BOT)).toBe(0)
  })

  it('counts its bound in UTF-8 bytes, so text outside ASCII evicts as it should', async () => {
    const maxBytes = 2_000
    const cache = createGatewayCache({ maxBytes })

    // About 1,100 characters, but over 3,000 bytes.
    cache.apply(BOT, 0, 'MESSAGE_CREATE', message(1, '日'.repeat(1_000)))

    expect(deleted(cache, 1)).toBeUndefined()
    expect(cache.bytes(BOT)).toBeLessThanOrEqual(maxBytes)
  })

  it('forgets the messages a shard brought outside cached guilds, such as DMs, when it starts a new session', async () => {
    const cache = createGatewayCache()
    // Another shard's guild stays cached.
    cache.apply(BOT, 1, 'GUILD_CREATE', guildCreate)
    const dm = { id: messageId(1), channel_id: '723456789012345678', author: USER, content: 'hi' }
    cache.apply(BOT, 0, 'MESSAGE_CREATE', dm)

    cache.apply(BOT, 0, 'READY', { guilds: [] })

    expect(
      cache.apply(BOT, 0, 'MESSAGE_DELETE', { id: dm.id, channel_id: dm.channel_id }),
    ).toBeUndefined()
  })

  it("keeps a channel's last message and last pin, as its messages and pins change them", async () => {
    const cache = createGatewayCache()
    cache.apply(BOT, 0, 'GUILD_CREATE', guildCreate)
    cache.apply(BOT, 0, 'MESSAGE_CREATE', message(1, 'latest'))
    cache.apply(BOT, 0, 'CHANNEL_PINS_UPDATE', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      last_pin_timestamp: '2026-12-10T00:00:00.000Z',
    })

    const typing = cache.apply(BOT, 0, 'TYPING_START', {
      guild_id: GUILD,
      channel_id: CHANNEL,
      user_id: USER.id,
    })

    expect(typing?.channel).toMatchObject({
      last_message_id: messageId(1),
      last_pin_timestamp: '2026-12-10T00:00:00.000Z',
    })
  })

  it("brings a new thread's parent channel", async () => {
    const cache = createGatewayCache()
    cache.apply(BOT, 0, 'GUILD_CREATE', guildCreate)

    const created = cache.apply(BOT, 0, 'THREAD_CREATE', {
      id: '823456789012345678',
      type: 11,
      parent_id: CHANNEL,
      guild_id: GUILD,
      name: 'plans',
    })

    expect(created?.parent?.name).toBe('general')
  })
})
