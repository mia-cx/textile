// "discord.js" as agent code sees it: the real package, with a Client that never connects.
// The bundler aliases `discord.js-real` to the installed package.
import { AsyncLocalStorage } from 'node:async_hooks'
import * as real from 'discord.js-real'

export * from 'discord.js-real'

/** Stands in for the bot token inside the isolate. The broker replays calls with the real one. */
const PLACEHOLDER_TOKEN = 'textile-broker'
/** The broker hands Gateway commands sent here, such as presence updates, to the bot host. */
const GATEWAY_URL = 'https://gateway.textile.internal/'

/**
 * The run each piece of work belongs to. One isolate can serve overlapping requests, as a user
 * Worker on Cloudflare does, so what a run creates, logs, and waits for is kept per run, not per
 * isolate.
 */
const runs = new AsyncLocalStorage()

/**
 * What the entry module reads back: every client the current run's agent code created, the events
 * discord.js itself listens for on each, and the run's state. `pending` holds what the run's
 * listeners returned, so the run waits for async handlers and reports their errors; work begun
 * outside any run, as by a timer a finished run left behind, belongs to no run and is not awaited.
 */
export const textile = {
  ownEvents: new WeakMap(),
  /** Run `work` as one run, with `state` (`newRun` in entry.js) its own. */
  run: (state, work) => runs.run(state, work),
  /** The current run's state, or undefined outside any run. */
  get current() {
    return runs.getStore()
  },
  get clients() {
    return runs.getStore()?.clients ?? []
  },
  get pending() {
    return runs.getStore()?.pending ?? []
  },
}

const sendToGateway = async (packet) => {
  const response = await fetch(GATEWAY_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(packet),
  })
  if (!response.ok) throw new Error((await response.json()).message)
}

const HTTP_URL = /^https?:\/\//

/** Textile's upload limit, which the broker enforces as `UPLOAD_LIMIT_BYTES`. */
const UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024
/** Enough for the broker's refusal; a longer error page yields only its status. */
const ERROR_LIMIT_BYTES = 4 * 1024

/** A response's body, or undefined once it passes `limit` bytes, which cancels the rest. */
const readUpTo = async (response, limit) => {
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > limit) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Why a fetched attachment failed: the broker's refusal, or the host's status. */
const failure = async (response) => {
  try {
    const { message } = JSON.parse(await readUpTo(response, ERROR_LIMIT_BYTES))
    if (typeof message === 'string') return message
  } catch {}
  return `HTTP ${response.status}`
}

/**
 * A URL attachment, fetched through the broker, which checks its host, and read no further than
 * the upload limit. Errors show the URL without its query or fragment, which may sign it.
 */
const download = async (url) => {
  const shown = url.origin + url.pathname
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Couldn't fetch the attachment ${shown}: ${await failure(response)}`)
  }
  const data = await readUpTo(response, UPLOAD_LIMIT_BYTES)
  if (data === undefined) {
    throw new Error(
      `The attachment ${shown} exceeds Textile's ${UPLOAD_LIMIT_BYTES / 1024 / 1024} MiB upload limit.`,
    )
  }
  return { data, contentType: response.headers.get('content-type') }
}

/**
 * discord.js reads a Buffer, a stream, a URL, or a file path. Here a Uint8Array or Blob becomes a
 * Buffer, a URL is fetched through the broker, and a path is refused, since an isolate has no
 * files. Unpatched, discord.js would upload a refused fetch's error as the file.
 */
const resolveFile = real.MessagePayload.resolveFile
real.MessagePayload.resolveFile = async function (fileLike) {
  const named = fileLike?.attachment !== undefined
  const attachment = named ? fileLike.attachment : fileLike
  const name = named ? fileLike.name : attachment?.name
  if (typeof attachment === 'string') {
    if (!HTTP_URL.test(attachment)) {
      throw new Error(
        `Workflows have no files, so ${attachment} can't be attached. Attach a Buffer, Uint8Array, Blob, or an http(s) URL on a granted host.`,
      )
    }
    const url = new URL(attachment)
    // Named by the path's last segment, never its query.
    return { ...(await download(url)), name: name ?? (url.pathname.split('/').pop() || 'file') }
  }
  if (attachment instanceof Blob) {
    const data = Buffer.from(await attachment.arrayBuffer())
    return resolveFile.call(this, { attachment: data, name })
  }
  if (attachment instanceof Uint8Array && !Buffer.isBuffer(attachment)) {
    const data = Buffer.from(attachment.buffer, attachment.byteOffset, attachment.byteLength)
    return resolveFile.call(this, { attachment: data, name })
  }
  return resolveFile.call(this, fileLike)
}

/** A guild's channels hand back a cached channel even when it is partial, unlike the client's. */
const fetchGuildChannel = real.GuildChannelManager.prototype.fetch
real.GuildChannelManager.prototype.fetch = function (id, options) {
  const force = options?.force || this.cache.get(id)?.partial
  return fetchGuildChannel.call(this, id, { ...options, force })
}

/**
 * Throws as any collector is made, by agent code or a package: every collector class extends
 * discord.js's `Collector`, whose own `super()` calls this. The methods that await one reject.
 * Logged too, since callers often catch what those methods reject with, as for a timeout.
 */
class NoCollectors {
  constructor() {
    const message =
      "Collectors, awaitMessages, awaitReactions, awaitMessageComponent, and awaitModalSubmit wait for later events, but each event runs in a fresh isolate, so they would never get one. Handle the later event in its own listener, such as client.on('interactionCreate', ...)."
    // biome-ignore lint/suspicious/noConsole: the run's console keeps the line in its own logs.
    console.error(message)
    throw new Error(message)
  }
}
Object.setPrototypeOf(real.Collector, NoCollectors)

/** Every partial discord.js has: the numeric values of its enum, not their reverse names. */
const PARTIALS = Object.values(real.Partials).filter((value) => typeof value === 'number')

export class Client extends real.Client {
  constructor(options) {
    // workerd forbids timers in global scope, so every sweeper interval is zeroed.
    const sweepers = Object.fromEntries(
      Object.entries({ ...real.Options.DefaultSweeperSettings, ...options?.sweepers }).map(
        ([key, value]) => [key, { ...value, interval: 0 }],
      ),
    )
    super({
      ...options,
      // An isolate starts every event with empty caches, so without partials discord.js drops
      // every event about an object it would have had to cache first, like a deleted message or
      // a scheduled event's subscriber.
      partials: [...new Set([...(options?.partials ?? []), ...PARTIALS])],
      sweepers,
      // The broker owns retries. A 429 it returns is still waited out here, per Retry-After.
      rest: { ...options?.rest, retries: 0, hashSweepInterval: 0, handlerSweepInterval: 0 },
    })
    this.token = PLACEHOLDER_TOKEN
    this.rest.setToken(PLACEHOLDER_TOKEN)
    // With no Gateway, no guild is cached, and discord.js drops a fetched guild channel whose guild
    // it has not seen. Keep it instead; it works by ID.
    const fetchChannel = this.channels.fetch.bind(this.channels)
    this.channels.fetch = (id, options) => fetchChannel(id, { allowUnknownGuild: true, ...options })
    // discord.js patches a cached channel in place, which leaves a stand-in of another type in the
    // wrong class. Its own channel update replaces one whose type changed.
    const addChannel = this.channels._add.bind(this.channels)
    this.channels._add = (data, ...rest) => {
      const cached = this.channels.cache.get(data.id)
      if (cached === undefined || data.type === undefined) return addChannel(data, ...rest)
      if (cached.type !== data.type) return this.actions.ChannelUpdate.handle(data).updated ?? null
      // Its type is no longer a guess, which entry.js marks as partial.
      delete cached.partial
      return addChannel(data, ...rest)
    }
    // Ready, so discord.js handles forwarded events at once instead of queueing them.
    this.ws.status = real.Status.Ready
    // The bot host holds the Gateway connection and sends commands, like setPresence, for it.
    this.ws.broadcast = (packet) => textile.pending.push(sendToGateway(packet))
    textile.clients.push(this)
    textile.ownEvents.set(this, new Set(this.eventNames()))
  }

  /** Never opens a Gateway connection. */
  async login() {
    return PLACEHOLDER_TOKEN
  }

  emit(event, ...args) {
    const listeners = this.rawListeners(event)
    // Keeps EventEmitter's own handling of an unheard event, such as throwing an unheard 'error'.
    if (listeners.length === 0) return super.emit(event, ...args)
    for (const listener of listeners) {
      try {
        textile.pending.push(Promise.resolve(listener.apply(this, args)))
      } catch (error) {
        textile.pending.push(Promise.reject(error))
      }
    }
    return true
  }
}

/** For `import Discord from 'discord.js'`, which Node also allows. */
export default { ...real, Client }
