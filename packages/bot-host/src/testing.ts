import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import type { Clock } from './clock.ts'

export * from './fake-voice.ts'

export interface GatewayPayload {
  readonly op: number
  readonly d?: unknown
  readonly s?: number | null
  readonly t?: string | null
}

/** One client connection to the fake Gateway. */
export interface FakeConnection {
  /** The path and query the client connected to, such as `/?v=10&encoding=json`. */
  readonly path: string
  /** Payloads the client sent, oldest first. */
  readonly received: GatewayPayload[]
  /** The close code once the socket closed. */
  closeCode: number | undefined
  /** Whether heartbeats get an ACK. Clear it to make the connection a zombie. */
  acknowledge: boolean
  readonly send: (payload: GatewayPayload) => void
  readonly close: (code: number) => void
  /**
   * Resolves once the client has handled every payload sent to it so far, such as the READY or
   * heartbeat ACK the fake answers with. A WebSocket ping's pong comes back only after them. A
   * test moving the clock waits for this first; seeing what the client sent proves nothing about
   * what it has read since. Resolves at once on a closed connection.
   */
  readonly delivered: () => Promise<void>
}

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 41_250

/** Where the fake Gateway sends a bot that asks to join a voice channel. */
export interface FakeVoiceRoute {
  readonly botId: string
  /** A voice server endpoint, such as `fakeVoiceServer().endpoint`. */
  readonly endpoint: string
}

/**
 * A local stand-in for Discord's Gateway: it says Hello, answers Identify with READY naming
 * itself as the resume URL, and acknowledges heartbeats. Given `voice`, it answers a voice state
 * update as Discord does, with the bot's new voice state and, when it joined a channel, the voice
 * server to connect to. Without it, voice joins go unanswered. Tests drive replays, drops, and
 * closes through `connections`.
 */
export const fakeGateway = async (
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  voice?: FakeVoiceRoute,
) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const url = `ws://127.0.0.1:${port}`
  const connections: FakeConnection[] = []
  const servers: string[] = []
  const serversPage = (query: URLSearchParams) =>
    servers
      .filter((id) => BigInt(id) > BigInt(query.get('after') ?? 0))
      .slice(0, Number(query.get('limit')))
      .map((id) => ({ id }))
  /** The bot's voice channel in each server, so only a move sends a new voice server. */
  const voiceChannels = new Map<string, string | null>()
  const rest: Array<{ readonly method: string; readonly path: string; readonly body: unknown }> = []
  /** The message at `path`: the newest one posted in its channel, never edited. */
  const messageAt = (path: string) => {
    const [, channel, id] = /^(.*)\/(\d+)$/.exec(path) ?? []
    const posted = rest.findLast((sent) => sent.path === channel)?.body
    return Object.assign({}, posted, { id, edited_timestamp: null })
  }
  server.on('connection', (socket, request) => {
    let pings = 0
    const connection: FakeConnection = {
      path: request.url ?? '/',
      received: [],
      closeCode: undefined,
      acknowledge: true,
      send: (payload) => {
        // A voice state the test sends, such as the bot being moved, is where Discord has it.
        if (payload.t === 'VOICE_STATE_UPDATE') {
          const { guild_id, channel_id, user_id } = payload.d as {
            guild_id: string
            channel_id: string | null
            user_id: string
          }
          if (user_id === voice?.botId) voiceChannels.set(guild_id, channel_id)
        }
        socket.send(JSON.stringify(payload))
      },
      close: (code) => socket.close(code),
      delivered: () =>
        new Promise((resolve) => {
          if (socket.readyState !== socket.OPEN) return resolve()
          // Each ping carries its own ID, so overlapping waits each get their own pong.
          const id = String(++pings)
          const done = () => {
            socket.off('pong', pong)
            socket.off('close', done)
            resolve()
          }
          const pong = (data: Buffer) => {
            if (String(data) === id) done()
          }
          socket.on('pong', pong)
          // A connection that closes first has nothing left to deliver.
          socket.on('close', done)
          socket.ping(id)
        }),
    }
    connections.push(connection)
    let sequence = 1
    socket.on('message', (data) => {
      const payload: GatewayPayload = JSON.parse(String(data))
      connection.received.push(payload)
      if (payload.op === 2) {
        connection.send({
          op: 0,
          t: 'READY',
          s: 1,
          d: {
            v: 10,
            session_id: 'fake-session',
            resume_gateway_url: url,
            guilds: servers.map((id) => ({ id, unavailable: true })),
          },
        })
      }
      if (payload.op === 1 && connection.acknowledge) connection.send({ op: 11 })
      if (payload.op === 4 && voice !== undefined) {
        const { guild_id, channel_id } = payload.d as {
          guild_id: string
          channel_id: string | null
        }
        const moved = voiceChannels.get(guild_id) !== channel_id
        connection.send({
          op: 0,
          t: 'VOICE_STATE_UPDATE',
          s: ++sequence,
          d: { guild_id, channel_id, user_id: voice.botId, session_id: 'fake-voice-session' },
        })
        if (channel_id !== null && moved) {
          connection.send({
            op: 0,
            t: 'VOICE_SERVER_UPDATE',
            s: ++sequence,
            d: { guild_id, token: 'fake-voice-token', endpoint: voice.endpoint },
          })
        }
      }
    })
    socket.on('close', (code) => {
      connection.closeCode = code
    })
    connection.send({ op: 10, d: { heartbeat_interval: heartbeatIntervalMs } })
  })
  return {
    url,
    connections,
    /** The IDs of the servers the bot is in, lowest first, as READY and the REST API name them. */
    servers,
    /**
     * REST calls other than `GET /gateway/bot`, `GET /applications/@me`, `GET /users/@me/guilds`,
     * and reads of a message, oldest first, with their parsed JSON bodies.
     */
    rest,
    /**
     * A `fetch` that answers `GET /gateway/bot` with this fake's URL, `shards` recommended
     * shards, and a fresh daily Identify budget, unless overridden. It posts channel messages,
     * unless `sendMessages` is false, when Discord refuses them as it does without Send Messages,
     * finds every message, as the newest one posted in its channel, and accepts interaction
     * responses and edits to them. `GET /applications/@me` names `interactionsEndpoint` as the
     * application's Interactions Endpoint URL, unset by default.
     */
    discordFetch:
      ({
        shards = 1,
        maxConcurrency = 1,
        remaining = 1000,
        sendMessages = true,
        interactionsEndpoint = null,
      }: {
        shards?: number
        maxConcurrency?: number
        remaining?: number
        sendMessages?: boolean
        interactionsEndpoint?: string | null
      } = {}): typeof fetch =>
      async (input, init) => {
        const { pathname, searchParams } = new URL(String(input))
        const path = pathname.replace(/^\/api\/v10/, '')
        const aboutBot = new Map<string, unknown>([
          ['/users/@me/guilds', serversPage(searchParams)],
          [
            '/applications/@me',
            { id: voice?.botId, interactions_endpoint_url: interactionsEndpoint },
          ],
          [
            '/gateway/bot',
            {
              url,
              shards,
              session_start_limit: {
                total: 1000,
                remaining,
                reset_after: 24 * 60 * 60 * 1000,
                max_concurrency: maxConcurrency,
              },
            },
          ],
        ]).get(path)
        if (aboutBot !== undefined) return Response.json(aboutBot)
        const method = init?.method ?? 'GET'
        if (method === 'GET' && /^\/channels\/\d+\/messages\/\d+$/.test(path)) {
          return Response.json(messageAt(path))
        }
        rest.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
        if (method === 'POST' && /^\/channels\/\d+\/messages$/.test(path)) {
          return sendMessages
            ? Response.json({ id: '111111111111111111' })
            : Response.json({ message: 'Missing Permissions', code: 50013 }, { status: 403 })
        }
        if (method === 'POST' && /^\/interactions\/\d+\/[^/]+\/callback$/.test(path)) {
          return new Response(null, { status: 204 })
        }
        if (method === 'PATCH' && /^\/webhooks\/\d+\/[^/]+\/messages\/@original$/.test(path)) {
          return Response.json({ id: '111111111111111112' })
        }
        return new Response(null, { status: 404 })
      },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate()
        server.close(() => resolve())
      }),
  }
}

/** A clock that moves only when told to, with a fixed `random`. Its `date` starts at `epochMs`. */
export const manualClock = (random = 0.5, epochMs = 0) => {
  let now = 0
  const pending = new Set<{ readonly at: number; readonly run: () => void }>()
  return {
    now: () => now,
    date: () => epochMs + now,
    random: () => random,
    schedule: (run, ms) => {
      const timer = { at: now + ms, run }
      pending.add(timer)
      return () => pending.delete(timer)
    },
    /** Move time forward, running each timer that comes due, in order. */
    advance: (ms: number) => {
      const target = now + ms
      for (;;) {
        const [due] = [...pending].filter((t) => t.at <= target).sort((a, b) => a.at - b.at)
        if (due === undefined) break
        pending.delete(due)
        // A timer overdue after `stall` runs late, as a real one would.
        now = Math.max(now, due.at)
        due.run()
      }
      now = target
    },
    /** Move time forward without running timers, like a blocked event loop. */
    stall: (ms: number) => {
      now += ms
    },
  } satisfies Clock & { advance: (ms: number) => void; stall: (ms: number) => void }
}
