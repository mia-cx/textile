/**
 * Each bot's Gateway cache, on the host whose shards receive its events: its guilds with their
 * roles, channels, threads, emoji, and voice states, the members events show, and its recent
 * messages. A
 * workflow's isolate starts every run with empty caches, so each event it forwards carries a
 * slice of this one, read before the event applies. Presences are never kept.
 */

type Raw = Record<string, unknown>

/**
 * What one event's listeners need from the bot's cache, as it stood before the event: raw Discord
 * objects, any of them missing when the cache never saw them or evicted them.
 */
export interface GatewaySlice {
  /** The event's guild: its ID, name, icon, owner, and roles. */
  readonly guild?: Raw
  /** The event's channel or thread. */
  readonly channel?: Raw
  /**
   * The type of the channel or thread the event is in, which most events leave out: the cached
   * channel's, or else the one its latest cached message came with.
   */
  readonly channelType?: number
  /** A thread's parent channel. */
  readonly parent?: Raw
  /** The member who acted, or whom the event is about, with their roles. */
  readonly member?: Raw
  /**
   * That member's voice state while they are in a voice channel: for a voice state update, the
   * state it changes.
   */
  readonly voiceState?: Raw
  /** The voice channel that state is in, when it isn't the event's channel. */
  readonly voiceChannel?: Raw
  /** The bot's own member in the event's guild. */
  readonly me?: Raw
  /** The message an update or delete changes, as it was. */
  readonly message?: Raw
}

export interface GatewayCacheOptions {
  /** The most one bot's cache holds, in bytes of its JSON. Zero turns the cache off. */
  readonly maxBytes?: number
  /** The most messages kept per channel, the most recent. */
  readonly messagesPerChannel?: number
}

export interface GatewayCache {
  /**
   * Apply one dispatch a shard of the bot received, and return the slice its listeners need, read
   * before it applied. Undefined when the cache holds nothing for it, or is off.
   */
  readonly apply: (
    botId: string,
    shardId: number,
    t: string,
    d: unknown,
  ) => GatewaySlice | undefined
  /** Forget the guilds a shard brought, once it stops here or starts a new session. */
  readonly dropShard: (botId: string, shardId: number) => void
  /** The bytes a bot's cache holds, as measured by `maxBytes`. */
  readonly bytes: (botId: string) => number
}

export const DEFAULT_CACHE_BYTES = 4 * 1024 * 1024
export const DEFAULT_MESSAGES_PER_CHANNEL = 50

/** What a guild's slice carries of the guild itself, beside its roles. */
const GUILD_FIELDS = ['id', 'name', 'icon', 'owner_id']
/** What a member keeps: never a presence, nor the permissions an interaction computed. */
const MEMBER_FIELDS = [
  'user',
  'nick',
  'avatar',
  'banner',
  'roles',
  'joined_at',
  'premium_since',
  'pending',
  'communication_disabled_until',
  'flags',
  'deaf',
  'mute',
]
const THREAD_TYPES = new Set([10, 11, 12])
/** Dispatches about a guild itself, which name it by `id`. GUILD_CREATE has no state before. */
const GUILD_ITSELF = new Set(['GUILD_UPDATE', 'GUILD_DELETE'])
/** Dispatches about a channel or thread itself, which name it by `id`. */
const CHANNEL_ITSELF = new Set([
  'CHANNEL_UPDATE',
  'CHANNEL_DELETE',
  'THREAD_UPDATE',
  'THREAD_DELETE',
  'THREAD_MEMBER_UPDATE',
  'THREAD_MEMBERS_UPDATE',
])
/** Dispatches that change or remove a message, whose listeners get it as it was. */
const MESSAGE_CHANGES = new Set(['MESSAGE_UPDATE', 'MESSAGE_DELETE'])

/** A cached object and its size, in bytes of its JSON. */
interface Sized {
  readonly value: Raw
  readonly bytes: number
}

interface CachedGuild {
  readonly shardId: number
  core: Sized
  readonly roles: Map<string, Sized>
  readonly emojis: Map<string, Sized>
  readonly channels: Map<string, Sized>
  bytes: number
}

/**
 * A guild's voice states, by user ID, only while they are in a voice channel. Kept apart from the
 * guild, since a shard that resumes on a new host sees voice states without a GUILD_CREATE.
 */
interface VoiceStates {
  readonly shardId: number
  readonly states: Map<string, Sized>
  bytes: number
}

/** A member or message, with the guild and the shard it came from, so either's reset drops it. */
interface Owned extends Sized {
  readonly guildId: string | undefined
  readonly shardId: number
}

interface CachedMessage extends Owned {
  readonly channelId: string
}

/** One bot's cache. Each map runs from least to most recently used. */
interface Store {
  bytes: number
  readonly guilds: Map<string, CachedGuild>
  /** By guild ID. */
  readonly voiceStates: Map<string, VoiceStates>
  /** By `guildId:userId`. */
  readonly members: Map<string, Owned>
  /** By `channelId:messageId`. */
  readonly messages: Map<string, CachedMessage>
  /** Each channel's message keys, least recent first. */
  readonly byChannel: Map<string, Set<string>>
}

/** One dispatch as it applies to a bot's cache, with the guild it names by `guild_id`. */
interface Applied {
  readonly s: Store
  readonly shardId: number
  readonly d: Raw
  readonly guildId: string | undefined
  readonly guild: CachedGuild | undefined
}

const sized = (value: Raw): Sized => ({
  value,
  bytes: Buffer.byteLength(JSON.stringify(value)),
})
const idOf = (value: unknown) => (typeof value === 'string' ? value : undefined)
const objectOf = (value: unknown) =>
  typeof value === 'object' && value !== null ? (value as Raw) : undefined
const listOf = (value: unknown) => (Array.isArray(value) ? (value as ReadonlyArray<Raw>) : [])
const pick = (raw: Raw, fields: ReadonlyArray<string>) =>
  Object.fromEntries(fields.filter((field) => field in raw).map((field) => [field, raw[field]]))
/** What a guild's channels or voice states hold under `id`, if any. */
const valueIn = (items: ReadonlyMap<string, Sized> | undefined, id: string | undefined) =>
  id === undefined ? undefined : items?.get(id)?.value
/** The least recently used key of an insertion-ordered map or set that isn't empty. */
const oldest = (keyed: ReadonlyMap<string, unknown> | ReadonlySet<string>) =>
  keyed.keys().next().value as string
/** Move `key` to the most recent end. */
const touch = <V>(map: Map<string, V>, key: string, value: V) => {
  map.delete(key)
  map.set(key, value)
}
/** Who acted, or whom the event is about. */
const userOf = (d: Raw) =>
  idOf(
    objectOf(d.user)?.id ??
      objectOf(d.author)?.id ??
      objectOf(objectOf(d.member)?.user)?.id ??
      d.user_id,
  )

/** The cache for every bot whose shards run on this host, each within `maxBytes`. */
export const createGatewayCache = ({
  maxBytes = DEFAULT_CACHE_BYTES,
  messagesPerChannel = DEFAULT_MESSAGES_PER_CHANNEL,
}: GatewayCacheOptions = {}): GatewayCache => {
  const bots = new Map<string, Store>()

  /** Set a guild's role, emoji, channel, or voice state, keeping sizes. */
  const putItem = (
    s: Store,
    holder: { bytes: number },
    items: Map<string, Sized>,
    raw: Raw,
    id = idOf(raw.id),
  ) => {
    if (id === undefined) return
    const next = sized(raw)
    const delta = next.bytes - (items.get(id)?.bytes ?? 0)
    items.set(id, next)
    holder.bytes += delta
    s.bytes += delta
  }
  const deleteItem = (
    s: Store,
    holder: { bytes: number },
    items: Map<string, Sized>,
    id: string,
  ) => {
    const gone = items.get(id)
    if (gone === undefined) return
    items.delete(id)
    holder.bytes -= gone.bytes
    s.bytes -= gone.bytes
  }
  const replaceItems = (s: Store, guild: CachedGuild, items: Map<string, Sized>, list: unknown) => {
    for (const id of [...items.keys()]) deleteItem(s, guild, items, id)
    for (const raw of listOf(list)) putItem(s, guild, items, raw)
  }

  const dropGuild = (s: Store, guildId: string) => {
    const guild = s.guilds.get(guildId)
    if (guild === undefined) return
    s.guilds.delete(guildId)
    s.bytes -= guild.bytes
  }

  const putGuild = (s: Store, shardId: number, d: Raw) => {
    const id = idOf(d.id)
    if (id === undefined || d.unavailable === true) return
    dropGuild(s, id)
    const core = sized(pick(d, GUILD_FIELDS))
    const guild: CachedGuild = {
      shardId,
      core,
      roles: new Map(),
      emojis: new Map(),
      channels: new Map(),
      bytes: core.bytes,
    }
    s.bytes += core.bytes
    s.guilds.set(id, guild)
    replaceItems(s, guild, guild.roles, d.roles)
    replaceItems(s, guild, guild.emojis, d.emojis)
    // GUILD_CREATE's channels and threads leave out their guild.
    for (const channel of [...listOf(d.channels), ...listOf(d.threads)]) {
      putItem(s, guild, guild.channels, { ...channel, guild_id: id })
    }
    // Who is in voice now: any state kept from before the guild went unavailable is stale.
    dropVoiceStates(s, id)
    for (const state of listOf(d.voice_states)) putVoiceState(s, shardId, id, state)
    for (const member of listOf(d.members)) putMember(s, shardId, id, member)
  }

  /** Keep a member's voice state while they are in a voice channel, without their member. */
  const putVoiceState = (
    s: Store,
    shardId: number,
    guildId: string,
    { member: _, ...state }: Raw,
  ) => {
    const userId = idOf(state.user_id)
    if (userId === undefined) return
    const held = s.voiceStates.get(guildId) ?? { shardId, states: new Map(), bytes: 0 }
    if (state.channel_id == null) deleteItem(s, held, held.states, userId)
    else putItem(s, held, held.states, state, userId)
    if (held.states.size === 0) s.voiceStates.delete(guildId)
    else touch(s.voiceStates, guildId, held)
  }
  const dropVoiceStates = (s: Store, guildId: string) => {
    const held = s.voiceStates.get(guildId)
    if (held === undefined) return
    s.voiceStates.delete(guildId)
    s.bytes -= held.bytes
  }

  const putMember = (
    s: Store,
    shardId: number,
    guildId: string,
    member: Raw,
    user = objectOf(member.user),
  ) => {
    const userId = idOf(user?.id)
    if (userId === undefined) return
    const key = `${guildId}:${userId}`
    const before = s.members.get(key)
    const next = {
      ...sized({ ...before?.value, ...pick(member, MEMBER_FIELDS), user }),
      guildId,
      shardId,
    }
    touch(s.members, key, next)
    s.bytes += next.bytes - (before?.bytes ?? 0)
  }
  const deleteMember = (s: Store, key: string) => {
    const gone = s.members.get(key)
    if (gone === undefined) return
    s.members.delete(key)
    s.bytes -= gone.bytes
  }

  const deleteMessage = (s: Store, key: string) => {
    const gone = s.messages.get(key)
    if (gone === undefined) return
    s.messages.delete(key)
    s.bytes -= gone.bytes
    const order = s.byChannel.get(gone.channelId)
    order?.delete(key)
    if (order?.size === 0) s.byChannel.delete(gone.channelId)
  }
  /** Keep a message, merged over what was kept of it, within its channel's cap. */
  const putMessage = (s: Store, shardId: number, d: Raw) => {
    const channelId = idOf(d.channel_id)
    const id = idOf(d.id)
    if (channelId === undefined || id === undefined) return
    const key = `${channelId}:${id}`
    const before = s.messages.get(key)
    // The member is kept as a member; a quoted message would double the size.
    const { member: _, referenced_message: __, ...message } = d
    const next = {
      ...sized({ ...before?.value, ...message }),
      channelId,
      guildId: idOf(d.guild_id),
      shardId,
    }
    touch(s.messages, key, next)
    s.bytes += next.bytes - (before?.bytes ?? 0)
    const order = s.byChannel.get(channelId) ?? new Set<string>()
    order.delete(key)
    order.add(key)
    s.byChannel.set(channelId, order)
    while (order.size > messagesPerChannel) deleteMessage(s, oldest(order))
  }

  /**
   * Forget guilds, with their voice states, members, and messages, and with `shardId` every voice
   * state, member, and message that shard brought, DMs included, in one pass over each.
   */
  const forget = (s: Store, ids: ReadonlySet<string>, shardId?: number) => {
    for (const id of ids) dropGuild(s, id)
    for (const [id, held] of [...s.voiceStates]) {
      if (held.shardId === shardId || ids.has(id)) dropVoiceStates(s, id)
    }
    const gone = ({ guildId, shardId: from }: Owned) =>
      from === shardId || (guildId !== undefined && ids.has(guildId))
    for (const [key, member] of [...s.members]) if (gone(member)) deleteMember(s, key)
    for (const [key, message] of [...s.messages]) if (gone(message)) deleteMessage(s, key)
  }

  /**
   * Evict until the bot fits: messages first, then members, then a guild's voice states, then
   * guilds, least recent first.
   */
  const fit = (s: Store) => {
    while (s.bytes > maxBytes) {
      if (s.messages.size > 0) deleteMessage(s, oldest(s.messages))
      else if (s.members.size > 0) deleteMember(s, oldest(s.members))
      else if (s.voiceStates.size > 0) dropVoiceStates(s, oldest(s.voiceStates))
      else if (s.guilds.size > 0) dropGuild(s, oldest(s.guilds))
      else return
    }
  }

  /** A channel's type: its own when it is cached, or else as its latest message names it. */
  const channelTypeOf = (s: Store, channelId: string | undefined, channel: Raw | undefined) => {
    const latest = [...(s.byChannel.get(channelId ?? '') ?? [])].at(-1) ?? ''
    const type = channel?.type ?? s.messages.get(latest)?.value.channel_type
    return typeof type === 'number' ? type : undefined
  }

  const sliceOf = (s: Store, botId: string, t: string, d: Raw): GatewaySlice | undefined => {
    const guildId = idOf(GUILD_ITSELF.has(t) ? d.id : d.guild_id)
    const channelId = idOf(CHANNEL_ITSELF.has(t) ? d.id : d.channel_id)
    const message =
      MESSAGE_CHANGES.has(t) && channelId !== undefined
        ? s.messages.get(`${channelId}:${String(d.id)}`)?.value
        : undefined
    const guild = guildId === undefined ? undefined : s.guilds.get(guildId)
    const channel = valueIn(guild?.channels, channelId)
    const channelType = channelTypeOf(s, channelId, channel)
    // A new thread isn't cached yet, but its payload names its parent.
    const thread = t === 'THREAD_CREATE' ? d : channel
    const parentId = THREAD_TYPES.has(thread?.type as number) ? idOf(thread?.parent_id) : undefined
    const parent = valueIn(guild?.channels, parentId)
    const memberOf = (userId: string | undefined) =>
      guildId === undefined || userId === undefined
        ? undefined
        : s.members.get(`${guildId}:${userId}`)?.value
    const userId = userOf(d) ?? idOf(objectOf(message?.author)?.id)
    const member = memberOf(userId)
    const voiceState = valueIn(
      guildId === undefined ? undefined : s.voiceStates.get(guildId)?.states,
      userId,
    )
    const voiceChannelId = idOf(voiceState?.channel_id)
    const voiceChannel =
      voiceChannelId === channelId ? undefined : valueIn(guild?.channels, voiceChannelId)
    // Even when the bot acted: a workflow may see its own member where it can't see other members.
    const me = memberOf(botId)
    const slice: GatewaySlice = {
      ...(guild && {
        guild: { ...guild.core.value, roles: [...guild.roles.values()].map(({ value }) => value) },
      }),
      ...(channel && { channel }),
      ...(channelType !== undefined && { channelType }),
      ...(parent && { parent }),
      ...(member && { member }),
      ...(voiceState && { voiceState }),
      ...(voiceChannel && { voiceChannel }),
      ...(me && { me }),
      ...(message && { message }),
    }
    return Object.keys(slice).length === 0 ? undefined : slice
  }

  const updateGuild = ({ s, d }: Applied) => {
    const guild = s.guilds.get(String(d.id))
    if (guild === undefined) return
    const core = sized({ ...guild.core.value, ...pick(d, GUILD_FIELDS) })
    guild.bytes += core.bytes - guild.core.bytes
    s.bytes += core.bytes - guild.core.bytes
    guild.core = core
    if ('roles' in d) replaceItems(s, guild, guild.roles, d.roles)
    if ('emojis' in d) replaceItems(s, guild, guild.emojis, d.emojis)
  }
  const putRole = ({ s, guild, d }: Applied) => {
    const role = objectOf(d.role)
    if (guild && role) putItem(s, guild, guild.roles, role)
  }
  const putChannel = ({ s, guild, d }: Applied) => {
    // A new thread's payload names the bot's own membership of it.
    const { member: _, newly_created: __, ...channel } = d
    if (guild) putItem(s, guild, guild.channels, channel)
  }
  /** Set fields of a cached channel that its messages and pins change. */
  const patchChannel = ({ s, guild, d }: Applied, fields: Raw) => {
    const channel = guild?.channels.get(String(d.channel_id))?.value
    if (guild && channel) putItem(s, guild, guild.channels, { ...channel, ...fields })
  }
  const deleteChannel = ({ s, guild, d }: Applied) => {
    const id = String(d.id)
    if (guild) deleteItem(s, guild, guild.channels, id)
    for (const key of [...(s.byChannel.get(id) ?? [])]) deleteMessage(s, key)
  }
  const putMessageOf = ({ s, shardId, guildId, d }: Applied) => {
    putMessage(s, shardId, d)
    const member = objectOf(d.member)
    if (guildId && member) putMember(s, shardId, guildId, member, objectOf(d.author))
  }
  const putMemberOf = ({ s, shardId, guildId, d }: Applied) => {
    if (guildId) putMember(s, shardId, guildId, d)
  }
  /** Interactions, reactions, and typing show who acted. */
  const putActor = ({ s, shardId, guildId, d }: Applied) => {
    const member = objectOf(d.member)
    if (guildId && member?.user) putMember(s, shardId, guildId, member)
  }

  /** How each dispatch changes the cache; any other puts the member it shows. */
  const UPDATES: Readonly<Record<string, (applied: Applied) => void>> = {
    GUILD_CREATE: ({ s, shardId, d }) => putGuild(s, shardId, d),
    GUILD_UPDATE: updateGuild,
    GUILD_DELETE: ({ s, d }) => forget(s, new Set([String(d.id)])),
    GUILD_ROLE_CREATE: putRole,
    GUILD_ROLE_UPDATE: putRole,
    GUILD_ROLE_DELETE: ({ s, guild, d }) => {
      if (guild) deleteItem(s, guild, guild.roles, String(d.role_id))
    },
    GUILD_EMOJIS_UPDATE: ({ s, guild, d }) => {
      if (guild) replaceItems(s, guild, guild.emojis, d.emojis)
    },
    CHANNEL_CREATE: putChannel,
    CHANNEL_UPDATE: putChannel,
    THREAD_CREATE: putChannel,
    THREAD_UPDATE: putChannel,
    CHANNEL_DELETE: deleteChannel,
    THREAD_DELETE: deleteChannel,
    THREAD_LIST_SYNC: ({ s, guild, d }) => {
      if (guild) for (const thread of listOf(d.threads)) putItem(s, guild, guild.channels, thread)
    },
    CHANNEL_PINS_UPDATE: (applied) =>
      patchChannel(applied, { last_pin_timestamp: applied.d.last_pin_timestamp ?? null }),
    GUILD_MEMBER_ADD: putMemberOf,
    GUILD_MEMBER_UPDATE: putMemberOf,
    GUILD_MEMBER_REMOVE: ({ s, guildId, d }) => {
      if (guildId) deleteMember(s, `${guildId}:${String(objectOf(d.user)?.id)}`)
    },
    MESSAGE_CREATE: (applied) => {
      putMessageOf(applied)
      patchChannel(applied, { last_message_id: applied.d.id })
    },
    MESSAGE_UPDATE: (applied) => {
      const { s, d } = applied
      // Discord sends the whole message, but one seen nowhere else is kept only if it says who
      // wrote it.
      if (d.author !== undefined || s.messages.has(`${String(d.channel_id)}:${String(d.id)}`)) {
        putMessageOf(applied)
      }
    },
    MESSAGE_DELETE: ({ s, d }) => deleteMessage(s, `${String(d.channel_id)}:${String(d.id)}`),
    MESSAGE_DELETE_BULK: ({ s, d }) => {
      for (const id of listOf(d.ids)) deleteMessage(s, `${String(d.channel_id)}:${String(id)}`)
    },
    VOICE_STATE_UPDATE: (applied) => {
      const { s, shardId, guildId, d } = applied
      if (guildId) putVoiceState(s, shardId, guildId, d)
      putActor(applied)
    },
    PRESENCE_UPDATE: () => {},
  }

  const dropShard = (botId: string, shardId: number) => {
    const s = bots.get(botId)
    if (s === undefined) return
    const ids = new Set<string>()
    for (const [id, guild] of s.guilds) if (guild.shardId === shardId) ids.add(id)
    forget(s, ids, shardId)
    if (s.guilds.size + s.voiceStates.size + s.members.size + s.messages.size === 0) {
      bots.delete(botId)
    }
  }

  return {
    apply: (botId, shardId, t, data) => {
      const d = objectOf(data)
      if (maxBytes <= 0 || d === undefined) return undefined
      // A new session replays nothing: the shard's guilds come again as GUILD_CREATE.
      if (t === 'READY') return void dropShard(botId, shardId)
      let s = bots.get(botId)
      if (s === undefined) {
        s = {
          bytes: 0,
          guilds: new Map(),
          voiceStates: new Map(),
          members: new Map(),
          messages: new Map(),
          byChannel: new Map(),
        }
        bots.set(botId, s)
      }
      const slice = sliceOf(s, botId, t, d)
      const guildId = idOf(d.guild_id)
      const guild = guildId === undefined ? undefined : s.guilds.get(guildId)
      ;(UPDATES[t] ?? putActor)({ s, shardId, d, guildId, guild })
      // An event in a guild keeps it from eviction longest.
      const touched = idOf(GUILD_ITSELF.has(t) ? d.id : d.guild_id)
      const current = touched === undefined ? undefined : s.guilds.get(touched)
      if (touched !== undefined && current !== undefined) touch(s.guilds, touched, current)
      fit(s)
      return slice
    },
    dropShard,
    bytes: (botId) => bots.get(botId)?.bytes ?? 0,
  }
}
