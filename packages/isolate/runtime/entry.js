// The isolate's main module. One request runs the agent's code once and reports what happened:
// a script's default export, a workflow's listeners for one Gateway event or schedule tick, the
// export one of its schedules calls, its fetch handler for one HTTP request, or a probe of which
// events, intents, schedules, and commands a workflow's clients declare, whether it has a fetch
// handler, and the features it declares settings for.
// A GET serves a Discord Activity's file instead.
// `discord.js`, `textile`, and `script.js` are CommonJS modules beside this one; importing them
// yields `module.exports`. An isolate that serves many runs loads each once, so `script.js` exports
// a function that evaluates the agent's code, and every run calls it for an instance of its own.
import { format } from 'node:util'
import discord from 'discord.js'
import textileModule from 'textile'

const {
  ApplicationCommandManager,
  ApplicationCommandType,
  ChannelType,
  Client,
  ClientApplication,
  ClientUser,
  ContextMenuCommandAssertions,
  SlashCommandAssertions,
  User,
  textile,
} = discord
const { useDatabase, useRuns } = textileModule
useRuns(() => textile.current)

const LOG_LIMIT_CHARS = 64 * 1024
const LEVELS = ['debug', 'info', 'log', 'warn', 'error']
const REDACTED = '[redacted]'
/** How deep util.inspect expands a console argument at most, which %o asks for. */
const INSPECT_DEPTH = 4
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom')

/** A run's own state, which nothing of another run in the same isolate reaches. */
const newRun = () => ({
  /** The discord.js Clients the agent's code created. */
  clients: [],
  /** What the agent's code exports, once evaluated. */
  exports: {},
  /** The features it declared settings for, by name. */
  settings: new Map(),
  /** The secret values it read, which its console lines are redacted of. */
  secrets: new Set(),
  /** What its listeners returned, for the run to wait for. */
  pending: [],
  /** Its console lines, and how many characters they take. */
  lines: [],
  chars: 0,
  /** Its timers still waiting. */
  timers: new Set(),
})

/**
 * The run's secrets as they read verbatim and JSON-escaped, longest first, so a value inside
 * another never leaves the rest of the longer one showing. Two per secret the workflow declared.
 */
const needles = ({ secrets }) =>
  [...new Set([...secrets].flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))].sort(
    (a, b) => b.length - a.length,
  )

const scrub = (text, found) =>
  found.reduce((redacted, needle) => redacted.replaceAll(needle, REDACTED), text)

/**
 * An empty object of `value`'s kind to copy it into, or undefined to leave it as it is: a built-in
 * with internal state, such as a Date or a Request, or an object that formats itself.
 */
const blank = (value) => {
  if (typeof value[INSPECT_CUSTOM] === 'function') return undefined
  if (value instanceof Error) return new Error()
  if (value instanceof Map) return new Map()
  if (value instanceof Set) return new Set()
  if (Array.isArray(value)) return []
  return Object.prototype.toString.call(value) === '[object Object]' ? {} : undefined
}

/**
 * Redacts `found` from console arguments before they are formatted, since util.inspect escapes
 * quotes, backslashes, and control characters and splits long strings at line breaks, so no
 * literal search finds a secret afterwards. Each string, including object keys and values, Map
 * and Set entries, and Error messages and stacks, is searched for each needle with replaceAll on
 * the literal: linear in the logged text, times the needles. Objects are copied, so the agent's
 * own stay as they were, and only as deep as util.inspect prints them.
 */
const redactor = (found) => {
  const copies = new Map()
  const redact = (value, depth) => {
    if (typeof value === 'string') return scrub(value, found)
    if (typeof value !== 'object' || value === null || depth > INSPECT_DEPTH) return value
    if (copies.has(value)) return copies.get(value)
    const copy = blank(value)
    if (copy === undefined) return value
    Object.setPrototypeOf(copy, Object.getPrototypeOf(value))
    // Registered before its contents, so a cycle leads back to the copy.
    copies.set(value, copy)
    const inner = (item) => redact(item, depth + 1)
    for (const key of Reflect.ownKeys(value)) {
      const property = Object.getOwnPropertyDescriptor(value, key)
      if ('value' in property) property.value = inner(property.value)
      Object.defineProperty(copy, key, property)
    }
    if (value instanceof Error) {
      // V8 computes `stack` in an accessor, which would read the copy's own trace.
      const stack = { value: inner(value.stack), writable: true, configurable: true }
      Object.defineProperty(copy, 'stack', stack)
    }
    if (value instanceof Map) {
      for (const [key, item] of Map.prototype.entries.call(value)) {
        Map.prototype.set.call(copy, inner(key), inner(item))
      }
    }
    if (value instanceof Set) {
      for (const item of Set.prototype.values.call(value)) Set.prototype.add.call(copy, inner(item))
    }
    return copy
  }
  return (value) => redact(value, 0)
}

/** `args` as the console prints them, without the secrets `run` has read. */
const formatted = (run, args) => {
  const found = needles(run)
  if (found.length === 0) return format(...args)
  // Scrubbed again after formatting for %j, which prints JSON as deep as it goes.
  return scrub(format(...args.map(redactor(found))), found)
}

/**
 * The console keeps each line in the run that printed it, so overlapping runs in one isolate never
 * see each other's output. A line printed outside any run, as by a timer a finished run left
 * behind, belongs to no run and is dropped.
 */
for (const level of LEVELS) {
  console[level] = (...args) => {
    const run = textile.current
    // Past the limit, nothing more is kept, so nothing more is formatted.
    if (run === undefined || run.chars > LOG_LIMIT_CHARS) return
    const line = level === 'log' ? formatted(run, args) : `${level}: ${formatted(run, args)}`
    run.chars += line.length
    if (run.chars <= LOG_LIMIT_CHARS) run.lines.push(line)
    else if (run.lines.at(-1) !== '[logs truncated]') run.lines.push('[logs truncated]')
  }
}

/**
 * Each timer agent code sets belongs to the run that set it, until it fires, is cleared, or the
 * run ends. A run that ends with some still waiting gets a warning: they never fire for it, since
 * the run is over. A run's entries go as it ends, so an isolate serving many requests, as a user
 * Worker does, keeps none of a finished run.
 */
const timerOwners = new Map()
const tracked = (start, stop, once) => {
  const forget = (timer) => {
    timerOwners.get(timer)?.timers.delete(timer)
    timerOwners.delete(timer)
  }
  const set = (callback, ...rest) => {
    const run = textile.current
    const timer = start(
      typeof callback === 'function' && once
        ? (...args) => {
            forget(timer)
            return callback(...args)
          }
        : callback,
      ...rest,
    )
    // A run that already ended keeps no timers: its work goes on only until the isolate stops it.
    if (run !== undefined && !run.ended) {
      run.timers.add(timer)
      timerOwners.set(timer, run)
    }
    return timer
  }
  const clear = (timer) => {
    forget(timer)
    return stop(timer)
  }
  return [set, clear]
}
;[globalThis.setTimeout, globalThis.clearTimeout] = tracked(setTimeout, clearTimeout, true)
;[globalThis.setInterval, globalThis.clearInterval] = tracked(setInterval, clearInterval, false)

/**
 * End the run's hold on its timers, warning in its logs about those it left waiting, pointing to
 * schedule().
 */
const releaseTimers = (run) => {
  run.ended = true
  if (run.timers.size === 0) return
  const count = run.timers.size === 1 ? '1 timer' : `${run.timers.size} timers`
  // biome-ignore lint/suspicious/noConsole: the run's console keeps the line in its own logs.
  console.warn(
    `The run ended with ${count} still waiting, which won't fire for it: a run ends with its listeners. To run code later, use schedule() from 'textile'.`,
  )
  for (const timer of run.timers) timerOwners.delete(timer)
  run.timers.clear()
}

const describe = (error) =>
  error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: 'Error', message: String(error) }

/** Wait for every listener, including those that later ones trigger; throw the first failure. */
const settle = async () => {
  let failure
  while (textile.pending.length > 0) {
    for (const result of await Promise.allSettled(textile.pending.splice(0))) {
      if (result.status === 'rejected' && failure === undefined) failure = result
    }
  }
  if (failure !== undefined) throw failure.reason
}

/**
 * Dispatches about a guild itself, which name it by `id`. GUILD_CREATE is left out: discord.js
 * emits guildCreate only for a guild it has not cached.
 */
const GUILD_ITSELF = new Set(['GUILD_UPDATE', 'GUILD_DELETE'])

/**
 * Dispatches whose channel gets no stand-in, since discord.js delivers them without it and the
 * channel may be a voice channel or a stage. A stand-in of either kind would stay cached with the
 * wrong type even after a fetch, so `client.channels.fetch(id)` reads the real one.
 */
const UNSEEDED_CHANNEL = new Set([
  'VOICE_STATE_UPDATE',
  'VOICE_CHANNEL_EFFECT_SEND',
  'GUILD_SCHEDULED_EVENT_CREATE',
  'GUILD_SCHEDULED_EVENT_UPDATE',
  'GUILD_SCHEDULED_EVENT_DELETE',
])

/**
 * The type of an event's channel, from the event or else its slice, or undefined when neither
 * knows it. A stage instance's channel is always a stage.
 */
const channelTypeOf = (t, data, slice) =>
  t.startsWith('STAGE_INSTANCE_')
    ? ChannelType.GuildStageVoice
    : (data.channel_type ?? slice.channelType)

/**
 * A text channel standing in for a channel of unknown type. It is partial, so fetching it asks
 * Discord, and the Client then replaces it with a channel of the right class.
 */
const guessChannel = (client, guild, id) => {
  const channel = client.channels._add(
    { id, type: ChannelType.GuildText, guild_id: guild.id },
    guild,
  )
  Object.defineProperty(channel, 'partial', { value: true, configurable: true })
}

/**
 * A thread whose payload doesn't say which kind it is, unless the slice brought it. A public
 * thread stands in for any: the kinds differ only in their type.
 */
const threadOf = (client, guild, id) =>
  client.channels.cache.get(id) ??
  client.channels._add({ id, type: ChannelType.PublicThread, guild_id: guild.id }, guild)

/**
 * A channel or thread as it was before an update: as the slice brought it, or else standing in
 * with only its ID, type, and parent.
 */
const channelBefore = (client, guild, data) =>
  client.channels.cache.get(data.id) ??
  client.channels._add(
    { id: data.id, type: data.type, parent_id: data.parent_id, guild_id: guild.id },
    guild,
  )

/** A role as the slice brought it with its guild, or standing in with only its ID. */
const roleOf = (guild, id) => guild.roles.cache.get(id) ?? guild.roles._add({ id })

/**
 * What discord.js must find cached to emit an update or a delete: the object it updates or
 * deletes. Each comes from the slice where it has it; otherwise an update's object before stands
 * in with only its IDs, and a delete hands over the payload.
 */
const SUBJECTS = {
  CHANNEL_UPDATE: channelBefore,
  THREAD_UPDATE: channelBefore,
  CHANNEL_DELETE: (client, guild, data) => client.channels._add(data, guild),
  THREAD_DELETE: (client, guild, data) => client.channels._add(data, guild),
  THREAD_MEMBERS_UPDATE: (client, guild, data) => threadOf(client, guild, data.id),
  THREAD_MEMBER_UPDATE: (client, guild, data) =>
    threadOf(client, guild, data.id).members._add({ user_id: data.user_id }),
  GUILD_ROLE_UPDATE: (_, guild, data) => roleOf(guild, data.role.id),
  GUILD_ROLE_DELETE: (_, guild, data) => roleOf(guild, data.role_id),
  AUTO_MODERATION_RULE_DELETE: (_, guild, data) => guild.autoModerationRules._add(data),
}

/** The event's guild with its roles, as the slice brought it, or a stand-in with only its ID. */
const guildOf = (client, id, cached) => {
  if (cached === undefined) return client.guilds._add({ id, unavailable: true })
  const guild = client.guilds._add({ ...cached, id })
  // discord.js counts a guild that came without its channels as unavailable.
  guild.available = true
  return guild
}

/** The message an update or delete changes, as it was, in its channel. */
const seedMessage = (client, message) => {
  if (message !== undefined) client.channels.cache.get(message.channel_id)?.messages?._add(message)
}

/**
 * discord.js drops an event for a guild, channel, or other object it has not cached, and an
 * isolate starts each run with empty caches. So each event brings the slice of the bot host's
 * cache its listeners need, as it stood before the event: its guild with roles, its channel, or at
 * least the channel's type, and a thread's parent, the member who acted and their voice state, the
 * bot's own member, and the message it updates or deletes. What the slice lacks stands in by ID:
 * the guild, the channel, and what the event updates or deletes.
 */
const seed = (client, { t, d: data }, slice = {}) => {
  const guildId = GUILD_ITSELF.has(t) ? data.id : data.guild_id
  if (guildId == null) {
    if (data.channel_id != null) seedDirectMessage(client, data)
    seedMessage(client, slice.message)
    return
  }
  const guild = guildOf(client, guildId, slice.guild)
  // The slice's channels have their real type, so they are seeded even where stand-ins are not.
  for (const channel of [slice.parent, slice.channel, slice.voiceChannel]) {
    if (channel !== undefined) client.channels._add({ ...channel, guild_id: guildId }, guild)
  }
  // The bot's own member makes `guild.members.me` and the getters that compare with it right.
  for (const member of [slice.member, slice.me]) {
    if (member !== undefined) guild.members._add(member)
  }
  // A voice state update's old state, and `member.voice` on any event.
  if (slice.voiceState !== undefined) guild.voiceStates._add(slice.voiceState)
  SUBJECTS[t]?.(client, guild, data)
  const id = data.channel?.id ?? data.channel_id
  if (id != null && !UNSEEDED_CHANNEL.has(t)) {
    const type = data.channel?.type ?? channelTypeOf(t, data, slice)
    if (type !== undefined) {
      client.channels._add({ ...data.channel, id, type, guild_id: guildId }, guild)
    } else if (!client.channels.cache.has(id)) guessChannel(client, guild, id)
  }
  seedMessage(client, slice.message)
}

/**
 * A direct message's channel is the DM with the other user. The event names them when they acted;
 * when the bot acted, or nobody is named, as in a delete, the channel is fetched by ID instead.
 * An interaction also brings its channel, which may be a group DM, with or without recipients.
 */
const seedDirectMessage = (client, data) => {
  const actor = data.author ?? data.user ?? (data.user_id && { id: data.user_id })
  const peer = actor && actor.id !== client.user.id ? actor : undefined
  // Only a one-to-one DM's recipient is the user who acted.
  const dm = (data.channel?.type ?? ChannelType.DM) === ChannelType.DM
  const channel = client.channels._add({
    id: data.channel_id,
    type: ChannelType.DM,
    ...(peer && dm ? { recipients: [peer] } : {}),
    ...data.channel,
  })
  // discord.js fetches a DM through its recipient, which this channel does not know.
  if (peer === undefined && dm)
    channel.fetch = (force = true) => client.channels.fetch(channel.id, { force })
}

const workflowClients = () => {
  if (textile.clients.length === 0) {
    throw new TypeError(
      'A workflow must create a discord.js Client at the top level and add its listeners there.',
    )
  }
  return textile.clients
}

/**
 * What READY sets on a client: the bot's user, and its application, whose ID a bot's user shares.
 * discord.js looks up a reaction's custom emoji among the application's emojis.
 */
const signIn = (client, user) => {
  client.user = new ClientUser(client, user)
  client.application = new ClientApplication(client, { id: user.id })
}

/**
 * Who the bot was before `event`. discord.js emits userUpdate only when applying the update
 * changes the profile, so a profile read after the change stands in with only the bot's ID.
 */
const userBefore = (client, { t, d }, user) => {
  if (t !== 'USER_UPDATE') return user
  const after = new User(client, user)
  return after._update(d).equals(after) ? { id: user.id } : user
}

/**
 * Hand one Gateway event to each client the workflow created, as its own shard would, seeded with
 * its cache slice.
 */
const deliver = async (event, slice, user) => {
  for (const client of workflowClients()) {
    signIn(client, userBefore(client, event, user))
    seed(client, event, slice)
    client.ws.handlePacket(event, { id: 0, status: client.ws.status })
  }
  await settle()
}

/** A workflow's `fetch` handler, from `export default { fetch(request) { ... } }`. */
const routeHandler = (script) => (typeof script?.fetch === 'function' ? script : undefined)

/**
 * Answer one inbound HTTP request with the workflow's fetch handler. Bodies cross the process
 * boundary in base64, so signature checks see the exact bytes the caller sent.
 */
const respond = async (script, request, user) => {
  const handler = routeHandler(script)
  if (handler === undefined) throw new TypeError('The workflow has no fetch handler.')
  for (const client of textile.clients) signIn(client, user)
  const bodyless = request.method === 'GET' || request.method === 'HEAD' || request.body === ''
  const response = await handler.fetch(
    new Request(request.url, {
      method: request.method,
      headers: request.headers,
      ...(bodyless ? {} : { body: Uint8Array.fromBase64(request.body) }),
    }),
  )
  if (!(response instanceof Response)) {
    throw new TypeError('The fetch handler must return a Response.')
  }
  const body = new Uint8Array(await response.arrayBuffer())
  await settle()
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: body.toBase64(),
  }
}

/** Hand one schedule tick to each client that declared its cron. */
const fire = async ({ cron, scheduledAt }, user) => {
  for (const client of workflowClients()) {
    signIn(client, user)
    if (client.options.schedules?.includes(cron)) {
      client.emit('schedule', { cron, scheduledAt: new Date(scheduledAt) })
    }
  }
  await settle()
}

/** Call the export a schedule names with its payload, as `schedule()` asked. */
const call = async (exported, { id, handler, payload, scheduledAt }, user) => {
  for (const client of textile.clients) signIn(client, user)
  const target = exported?.[handler]
  if (typeof target !== 'function') {
    throw new TypeError(
      `Schedule ${id} calls ${handler}, which the workflow no longer exports. Export it again, or cancel the schedule with unschedule('${id}').`,
    )
  }
  await target(payload, { id, scheduledAt: new Date(scheduledAt) })
  await settle()
}

/** A client's own schedules, which only its own `schedule` listeners hear. */
const schedulesOf = (client) => {
  const schedules = client.options.schedules ?? []
  if (!Array.isArray(schedules)) {
    throw new TypeError("A Client's schedules option must be an array of cron expressions.")
  }
  const listening = client.listenerCount('schedule') > 0
  if (schedules.length > 0 && !listening) {
    throw new TypeError(
      "A Client declares schedules, but nothing listens for them: add client.on('schedule', (tick) => { ... }) on that Client.",
    )
  }
  if (schedules.length === 0 && listening) {
    throw new TypeError(
      "A Client listens for 'schedule', but declares no schedules: list cron expressions in its schedules option.",
    )
  }
  return schedules
}

/** `check`'s result, its failure told as what is wrong with `what`. */
const naming = (what, check) => {
  try {
    return check()
  } catch (error) {
    // discord.js's builders say what they wanted beside the message.
    const wanted = typeof error?.expected === 'string' ? `: ${error.expected}` : ''
    throw new TypeError(`${what} isn't valid. ${error?.message ?? error}${wanted}`)
  }
}

/** Check the names and descriptions of `options`, and of those inside them, as builders check theirs. */
const checkOptions = (what, options) => {
  for (const [at, option] of (options ?? []).entries()) {
    const which = `${what}.options[${at}]${typeof option.name === 'string' ? ` (${option.name})` : ''}`
    checkNamed(which, option)
    checkOptions(which, option.options)
  }
}

const checkNamed = (what, { name, description }) => {
  naming(`${what}: its name`, () => SlashCommandAssertions.validateName(name))
  naming(`${what}: its description`, () => SlashCommandAssertions.validateDescription(description))
}

/**
 * A client's own commands as Discord's API takes them, made by discord.js as it makes those given
 * to `commands.create`, and the names and descriptions in a plain object checked as its builders check theirs.
 */
const commandsOf = (client) => {
  const commands = client.options.commands ?? []
  if (!Array.isArray(commands)) {
    throw new TypeError(
      "A Client's commands option must be an array of commands: each a SlashCommandBuilder, a ContextMenuCommandBuilder, or its JSON.",
    )
  }
  return commands.map((declared, at) => {
    const what = `commands[${at}]${typeof declared?.name === 'string' ? ` (${declared.name})` : ''}`
    const command = naming(what, () => ApplicationCommandManager.transformCommand(declared))
    const type = command.type ?? ApplicationCommandType.ChatInput
    if (type === ApplicationCommandType.ChatInput) {
      checkNamed(what, command)
      checkOptions(what, command.options)
    } else {
      naming(`${what}: its name`, () => ContextMenuCommandAssertions.validateName(command.name))
    }
    return { ...command, type }
  })
}

const probe = (script, { settings }) => {
  const route = routeHandler(script) !== undefined
  // A workflow that only answers its route needs no client.
  const clients = route ? textile.clients : workflowClients()
  return {
    schedules: [...new Set(clients.flatMap(schedulesOf))],
    commands: clients.flatMap(commandsOf),
    events: [
      ...new Set(
        clients.flatMap((client) =>
          client
            .eventNames()
            .filter((name) => typeof name === 'string' && !textile.ownEvents.get(client).has(name)),
        ),
      ),
    ],
    intents: clients.reduce((all, client) => all | client.options.intents.bitfield, 0),
    route,
    settings: [...settings.values()],
  }
}

/** Evaluate the agent's code, and the packages bundled with it, afresh for `run`. */
const evaluate = async (run) => {
  // Loaded here, not at the top, so a failing import is the agent's error, not workerd's.
  const { default: script } = await import('./script.js')
  const module = { exports: run.exports }
  script.call(module.exports, module, module.exports)
  run.exports = module.exports
  return run.exports
}

/** Run what `input` asks for and report it, with the run's own console lines. */
const execute = async (
  { user, event, slice, tick, scheduled, probe: probing, request: inbound },
  run,
) => {
  const { lines: logs } = run
  try {
    const exported = await evaluate(run)
    const script = exported.default
    let result
    if (event !== undefined) result = await deliver(event, slice, user)
    else if (tick !== undefined) result = await fire(tick, user)
    else if (scheduled !== undefined) result = await call(exported, scheduled, user)
    else if (inbound !== undefined) result = await respond(script, inbound, user)
    else if (probing) result = probe(script, run)
    else {
      if (typeof script !== 'function') {
        throw new TypeError(
          'The script must default-export a function: export default async ({ client }) => { ... }',
        )
      }
      const client = new Client({ intents: [] })
      signIn(client, user)
      result = await script({ client })
      await settle()
    }
    releaseTimers(run)
    // Stringified here so an unserializable result is the agent's error, not a crash.
    return new Response(JSON.stringify({ outcome: 'completed', result: result ?? null, logs }))
  } catch (error) {
    releaseTimers(run)
    return Response.json({ outcome: 'threw', error: describe(error), logs })
  }
}

/** Runs arrive as posts; a read is a request for a Discord Activity's file. */
const READS = new Set(['GET', 'HEAD'])

export default {
  async fetch(request, env) {
    // The Activity's files, which a revision that carries them is uploaded with. Its user Worker
    // runs first for every request, so its runs are never answered with a file.
    if (READS.has(request.method)) {
      return env.ASSETS === undefined
        ? new Response(null, { status: 404 })
        : env.ASSETS.fetch(request)
    }
    // A user Worker's bindings are the same for every request, so overlapping runs share them.
    useDatabase(env.DB)
    const input = await request.json()
    // Each request is its own run, even while another runs in this isolate.
    const run = newRun()
    return textile.run(run, () => execute(input, run))
  },
}
