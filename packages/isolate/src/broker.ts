import type { OperationEntry } from '@mia-cx/discord-catalog'
import type { DiscordRequest, DiscordRestError, DiscordUpload } from '@textile/discord-api/relay'
import type { Storage } from '@textile/storage'
import { Effect } from 'effect'
import {
  checkAgent,
  checkHost,
  checkOperation,
  type ForwardedInteraction,
  matchOperation,
  type ScriptGrants,
} from './grants.ts'

/** Handles every request an isolate makes, whatever its URL. */
export type Broker = (request: Request) => Promise<Response>

/** The destination could not be shown to be public, so nothing was sent. */
export class EgressBlockedError extends Error {
  override name = 'EgressBlockedError'
}

export interface Denial {
  readonly method: string
  readonly url: string
  readonly reason: string
}

export interface BrokerOptions {
  readonly operations: ReadonlyArray<OperationEntry>
  readonly grants: ScriptGrants
  /** Replays an authorized Discord call with the real token, aborting it when `signal` does. */
  readonly discord: (
    call: DiscordRequest,
    signal: AbortSignal,
  ) => Effect.Effect<unknown, DiscordRestError>
  /**
   * Outbound HTTP to granted hosts, such as `fetchPublic` on a bot host. It rejects with an
   * `EgressBlockedError` to refuse a destination. Without it, every other host is refused.
   */
  readonly egress?: (request: Request) => Promise<Response>
  /** The interaction a workflow run received. Without one, interaction replies are refused. */
  readonly interaction?: ForwardedInteraction
  /** Whose message or interaction the run handles, the only author its events for agents may name. */
  readonly personId?: string
  /**
   * Sets the bot's presence over its Gateway connection. Without it, setPresence is refused.
   * Rejects with a message the run sees.
   */
  readonly updatePresence?: (presence: Presence) => Promise<void>
  /** The workflow's own key-value store. Without it, KV calls are refused. */
  readonly kv?: KvStore
  /** The workflow's scheduled work. Without it, `schedule()` and `unschedule()` are refused. */
  readonly schedules?: ScheduleStore
  /** The agents people keep connected to the bot. Without it, `agents` calls are refused. */
  readonly agents?: ConnectedAgents
  readonly onDenied: (denial: Denial) => void
}

/**
 * What became of a message for a connected agent: it took it, it refused it, as from someone who
 * may not reach it, no agent of that name is connected, or it was sent and the agent didn't confirm
 * it, so it may still act on it.
 */
export type AgentDelivery = 'taken' | 'refused' | 'offline' | 'unconfirmed'

/** The agents connected to a bot, by the name each was started with (scripts/agent.mjs). */
export interface ConnectedAgents {
  readonly deliver: (name: string, event: unknown) => Promise<AgentDelivery>
}

/** A connected agent's name. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

/** A workflow's scheduled work, as its runs add and cancel it (`storedSchedules`). */
export interface ScheduleStore {
  /**
   * Schedule a call of export `handler` with `payload`, JSON text, at `when`, as `schedule()`
   * sent it. Resolves its ID, or why it was refused.
   */
  readonly add: (
    when: unknown,
    handler: string,
    payload: string,
  ) => Promise<{ readonly id: string } | { readonly refusal: string }>
  /** False when the workflow has nothing pending by that ID. */
  readonly cancel: (id: string) => Promise<boolean>
}

/** A workflow's key-value store. Values are JSON text. */
export interface KvStore {
  readonly get: (key: string) => Promise<string | undefined>
  /** Resolves to why the value was not stored, or undefined once it is. */
  readonly set: (key: string, value: string) => Promise<string | undefined>
  readonly delete: (key: string) => Promise<void>
}

/** What a workflow's KV keys and values may take together. */
export const KV_LIMIT_BYTES = 1024 * 1024
export const KV_KEY_LIMIT_BYTES = 512

/** Workflow `workflowId`'s KV store, kept in storage, within its limits. */
export const storedKv = (
  storage: Pick<Storage, 'loadWorkflowValue' | 'storeWorkflowValue' | 'deleteWorkflowValue'>,
  workflowId: string,
): KvStore => ({
  get: (key) => storage.loadWorkflowValue(workflowId, key),
  set: async (key, value) => {
    if (Buffer.byteLength(key) > KV_KEY_LIMIT_BYTES) {
      return `A KV key takes at most ${KV_KEY_LIMIT_BYTES} bytes.`
    }
    const { stored, bytes } = await storage.storeWorkflowValue(
      workflowId,
      key,
      value,
      KV_LIMIT_BYTES,
    )
    return stored
      ? undefined
      : `The workflow's KV keys and values would take ${bytes} bytes, past its limit of ${KV_LIMIT_BYTES}. Delete keys to make room.`
  },
  delete: async (key) => {
    await storage.deleteWorkflowValue(workflowId, key)
  },
})

/** A Gateway presence update, as discord.js's setPresence sends it. */
export interface Presence {
  readonly since: number | null
  readonly activities: ReadonlyArray<Record<string, unknown>>
  readonly status: string
  readonly afk: boolean
}

const DISCORD_API = '/api/v10/'
const DISCORD_HOST = 'discord.com'
/** Discord's domains, whose hosts may each answer its API: only `DISCORD_HOST` is brokered. */
const DISCORD_DOMAINS = [DISCORD_HOST, 'discordapp.com']
/** The hosts on them that never do: attachments and avatars, and Discord's status page. */
const DISCORD_FILES_AND_PAGES = ['cdn.discordapp.com', 'status.discord.com']

/** Whether `hostname` is one of Discord's that may answer its API. A trailing dot changes nothing. */
const answersDiscordApi = (hostname: string) => {
  const host = hostname.replace(/\.$/, '')
  return (
    !DISCORD_FILES_AND_PAGES.includes(host) &&
    DISCORD_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
  )
}

const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}
/** Where the discord.js shim sends Gateway commands. */
const GATEWAY_HOST = 'gateway.textile.internal'
/** Where the `textile` module sends KV calls, naming the key in the `key` query parameter. */
const KV_HOST = 'kv.textile.internal'
/**
 * Where the `textile` module sends `schedule()`, as a POST of `{ when, handler, payload }`, and
 * `unschedule()`, as a DELETE naming the schedule in the `id` query parameter.
 */
const SCHEDULES_HOST = 'schedules.textile.internal'
/** Where the `textile` module sends messages for a connected agent, as a POST of `{ name, event }`. */
const AGENTS_HOST = 'agents.textile.internal'
const PRESENCE_UPDATE = 3
const STATUSES = new Set(['online', 'idle', 'dnd', 'invisible'])
/** Playing, Streaming, Listening, Watching, Custom, Competing. */
const MAX_ACTIVITY_TYPE = 5
/** Far below the Gateway's 4096-byte payload limit, and above any presence a bot can show. */
const PRESENCE_LIMIT_BYTES = 2048

const optionalString = (value: unknown) => value === undefined || typeof value === 'string'

/**
 * The presence an isolate asked for, rebuilt from the fields discord.js's setPresence sends, or
 * undefined when malformed or oversized. Such a presence makes Discord drop the bot's whole
 * Gateway connection, and the shard repeats it on every identify.
 */
const parsePresence = (value: unknown): Presence | undefined => {
  if (typeof value !== 'object' || value === null) return undefined
  if (Buffer.byteLength(JSON.stringify(value)) > PRESENCE_LIMIT_BYTES) return undefined
  const { since, activities, status, afk } = value as Record<string, unknown>
  if (
    !(since === null || typeof since === 'number') ||
    typeof afk !== 'boolean' ||
    typeof status !== 'string' ||
    !STATUSES.has(status) ||
    !Array.isArray(activities)
  ) {
    return undefined
  }
  const parsed: Array<Record<string, unknown>> = []
  for (const activity of activities as ReadonlyArray<Record<string, unknown> | null>) {
    const { name, type, state, url } = activity ?? {}
    if (
      typeof name !== 'string' ||
      !Number.isInteger(type) ||
      (type as number) < 0 ||
      (type as number) > MAX_ACTIVITY_TYPE ||
      !optionalString(state) ||
      !optionalString(url)
    ) {
      return undefined
    }
    parsed.push({
      name,
      type,
      ...(state === undefined ? {} : { state }),
      ...(url === undefined ? {} : { url }),
    })
  }
  return { since, afk, status, activities: parsed }
}

/** A Discord-shaped error body, so discord.js inside the isolate raises its usual DiscordAPIError. */
const discordError = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ code: 0, message }, { status, headers })

const replyFor = (result: unknown) =>
  result instanceof ArrayBuffer
    ? new Response(result.byteLength === 0 ? null : result, {
        status: result.byteLength === 0 ? 204 : 200,
      })
    : Response.json(result)

const failureFor = (error: DiscordRestError) => {
  switch (error._tag) {
    case 'DiscordRateLimitError': {
      const seconds = error.retryAfterMs / 1000
      return Response.json(
        { code: 0, message: error.message, retry_after: seconds, global: error.global },
        {
          status: 429,
          headers: {
            'retry-after': String(seconds),
            'x-ratelimit-scope': error.global ? 'global' : 'user',
            ...(error.global ? { 'x-ratelimit-global': 'true' } : {}),
          },
        },
      )
    }
    case 'DiscordPermissionError':
      return discordError(403, `${error.message} ${error.suggestion}`)
    case 'DiscordApiError':
      return Response.json(
        {
          code: error.discordCode ?? 0,
          message: [error.message, ...error.issues].join('\n'),
        },
        { status: error.httpStatus ?? 502 },
      )
    case 'RateGuardTrippedError':
      return discordError(503, error.message)
  }
}

/** JSON bodies are small; the broker buffers one in relay memory, so it is capped. */
const BODY_LIMIT_BYTES = 1024 * 1024
/**
 * Textile's cap on one upload request, its files and fields together, since the broker buffers
 * it in relay memory. It matches Discord's 10 MiB file limit in servers without boosts.
 */
export const UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024
const MULTIPART = 'multipart/form-data'

type Refusal = { readonly refusal: string }
/** A request body as the broker replays it: JSON, or an upload. */
type Payload = { readonly body?: unknown; readonly upload?: DiscordUpload }

/** The body's bytes, or undefined once they pass `limit`. */
const readBytes = async (request: Request, limit: number) => {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength
    if (size > limit) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const contentType = (request: Request) => request.headers.get('content-type') ?? ''

const readBody = async (request: Request): Promise<Payload | Refusal> => {
  const bytes = await readBytes(request, BODY_LIMIT_BYTES)
  if (bytes === undefined) return { refusal: `The body exceeds ${BODY_LIMIT_BYTES} bytes.` }
  const text = bytes.toString('utf8')
  if (text === '') return {}
  if (!contentType(request).startsWith('application/json')) {
    return { refusal: 'Bodies are JSON, or multipart for operations that upload files.' }
  }
  try {
    return { body: JSON.parse(text) as unknown }
  } catch {
    return { refusal: 'The body is not valid JSON.' }
  }
}

/**
 * A multipart Discord upload, replayed part for part: its files, and text fields such as
 * `payload_json`, or a sticker's `name` and `tags`, which Discord checks itself.
 */
const readUpload = async (request: Request): Promise<Payload | Refusal> => {
  const bytes = await readBytes(request, UPLOAD_LIMIT_BYTES)
  if (bytes === undefined) {
    return {
      refusal: `The upload exceeds Textile's ${UPLOAD_LIMIT_BYTES / 1024 / 1024} MiB request limit.`,
    }
  }
  const form = await new Response(bytes, { headers: { 'content-type': contentType(request) } })
    .formData()
    .catch(() => undefined)
  if (form === undefined) return { refusal: 'The multipart body is malformed.' }
  const files: DiscordUpload['files'][number][] = []
  const fields: Record<string, string> = {}
  for (const [key, value] of form) {
    if (typeof value === 'string') {
      fields[key] = value
      continue
    }
    files.push({
      key,
      name: value.name,
      data: Buffer.from(await value.arrayBuffer()),
      ...(value.type === '' ? {} : { contentType: value.type }),
    })
  }
  // Without a file, @discordjs/rest would send the fields as JSON.
  if (files.length === 0) return { refusal: 'A multipart body carries at least one file.' }
  return { upload: { files, fields } }
}

const auditLogReason = (request: Request): { readonly reason?: string } | Refusal => {
  const header = request.headers.get('x-audit-log-reason')
  if (header === null) return {}
  try {
    return { reason: decodeURIComponent(header) }
  } catch {
    return { refusal: 'X-Audit-Log-Reason is not valid URI encoding.' }
  }
}

/**
 * The isolate's only outbound service.
 *
 * A Discord REST call is matched to a catalog operation by method and path, checked against the
 * script's grants, and replayed through the relay's own client, which holds the real token. The
 * placeholder token the isolate sent is discarded. Anything else is outbound HTTP, allowed only to
 * granted hosts on the public internet.
 */
export const makeBroker = (options: BrokerOptions): Broker => {
  const refuse = (request: Request, reason: string) => {
    options.onDenied({ method: request.method, url: request.url, reason })
    return discordError(403, `Refused by the script broker: ${reason}`)
  }

  /** `path` is decoded, to match templates; `route` is as requested, to replay unchanged. */
  const discord = async (request: Request, url: URL, path: string, route: `/${string}`) => {
    const operation = matchOperation(options.operations, request.method, path)
    if (operation === undefined) {
      return refuse(request, `${request.method} ${path} is not a cataloged Discord operation.`)
    }
    const decision = checkOperation(options.grants, operation, path, options.interaction)
    if (!decision.allowed) return refuse(request, decision.reason)
    // An interaction reply carries its own credential in the path; the bot's token stays out.
    const ownCredential = operation.pathParams.some((param) => param.endsWith('_token'))

    const reason = auditLogReason(request)
    if ('refusal' in reason) return refuse(request, reason.refusal)
    const upload = contentType(request).startsWith(MULTIPART)
    if (upload && operation.requestBody?.multipart !== true) {
      return refuse(request, `${operation.operationId} takes no files.`)
    }
    const body = upload ? await readUpload(request) : await readBody(request)
    if ('refusal' in body) return refuse(request, body.refusal)
    return Effect.runPromise(
      options
        .discord(
          {
            method: operation.method,
            route,
            operationFamily: operation.family,
            ...(ownCredential ? { auth: false } : {}),
            ...(url.search === '' ? {} : { query: url.searchParams }),
            ...(body.body === undefined ? {} : { body: body.body }),
            ...(body.upload === undefined ? {} : { upload: body.upload }),
            ...(reason.reason === undefined ? {} : { auditLogReason: reason.reason }),
          },
          request.signal,
        )
        .pipe(
          Effect.map(replyFor),
          Effect.catch((error) => Effect.succeed(failureFor(error))),
        ),
      { signal: request.signal },
    )
  }

  const outbound = async (request: Request, url: URL) => {
    const decision = checkHost(options.grants, url)
    if (!decision.allowed) return refuse(request, decision.reason)
    if (options.egress === undefined) return refuse(request, 'Outbound HTTP is not available here.')
    return options.egress(request).catch((error: unknown) => {
      if (error instanceof EgressBlockedError) return refuse(request, error.message)
      throw error
    })
  }

  const gateway = async (request: Request) => {
    if (options.updatePresence === undefined) {
      return refuse(request, 'Gateway calls such as setPresence are available to workflows only.')
    }
    const body = await readBody(request)
    if ('refusal' in body) return refuse(request, body.refusal)
    const { op, d } = (body.body ?? {}) as { op?: unknown; d?: unknown }
    if (op !== PRESENCE_UPDATE) {
      return refuse(request, `Gateway opcode ${String(op)} is not supported; only setPresence is.`)
    }
    const presence = parsePresence(d)
    if (presence === undefined) return refuse(request, 'The presence is malformed.')
    try {
      await options.updatePresence(presence)
    } catch (error) {
      return discordError(503, error instanceof Error ? error.message : String(error))
    }
    return new Response(null, { status: 204 })
  }

  const kv = async (request: Request, url: URL, store: KvStore) => {
    const key = url.searchParams.get('key')
    // Postgres text holds no NUL.
    if (key === null || key === '' || key.includes('\0')) {
      return discordError(400, 'A KV key is a non-empty string without NUL characters.')
    }
    try {
      switch (request.method) {
        case 'GET': {
          const value = await store.get(key)
          return value === undefined
            ? new Response(null, { status: 404 })
            : new Response(value, { headers: { 'content-type': 'application/json' } })
        }
        case 'PUT': {
          const body = await readBody(request)
          if ('refusal' in body) return discordError(400, body.refusal)
          if (body.body === undefined) return discordError(400, 'A KV value must be JSON.')
          const refusal = await store.set(key, JSON.stringify(body.body))
          return refusal === undefined
            ? new Response(null, { status: 204 })
            : discordError(413, refusal)
        }
        case 'DELETE':
          await store.delete(key)
          return new Response(null, { status: 204 })
        default:
          return discordError(405, `KV supports GET, PUT, and DELETE, not ${request.method}.`)
      }
    } catch {
      // The store reports its own failures to the operator.
      return discordError(503, "The workflow's KV store is unavailable. Try again later.")
    }
  }

  const schedules = async (request: Request, url: URL, store: ScheduleStore) => {
    try {
      switch (request.method) {
        case 'POST': {
          const body = await readBody(request)
          if ('refusal' in body) return discordError(400, body.refusal)
          const { when, handler, payload = null } = (body.body ?? {}) as Record<string, unknown>
          if (typeof handler !== 'string') return discordError(400, 'A schedule names its handler.')
          const added = await store.add(when, handler, JSON.stringify(payload))
          return 'refusal' in added
            ? discordError(400, added.refusal)
            : Response.json(added, { status: 201 })
        }
        case 'DELETE':
          return Response.json({ cancelled: await store.cancel(url.searchParams.get('id') ?? '') })
        default:
          return discordError(405, `Schedules take POST and DELETE, not ${request.method}.`)
      }
    } catch {
      // The store reports its own failures to the operator.
      return discordError(503, "The workflow's schedules are unavailable. Try again later.")
    }
  }

  const agents = async (request: Request, connected: ConnectedAgents) => {
    const body = await readBody(request)
    if ('refusal' in body) return discordError(400, body.refusal)
    const { name, event } = (body.body ?? {}) as Record<string, unknown>
    if (typeof name !== 'string' || !AGENT_NAME.test(name)) {
      return discordError(
        400,
        "An agent's name takes 1 to 32 lowercase letters, digits, and dashes.",
      )
    }
    const decision = checkAgent(options.grants, name, event, options.personId)
    if (!decision.allowed) return refuse(request, decision.reason)
    return Response.json({ delivery: await connected.deliver(name, event) })
  }

  return async (request) => {
    const url = new URL(request.url)
    if (url.hostname === GATEWAY_HOST) return gateway(request)
    if (url.hostname === AGENTS_HOST) {
      return options.agents === undefined
        ? refuse(
            request,
            'Connected agents are available only to workflows on Workers for Platforms.',
          )
        : agents(request, options.agents)
    }
    if (url.hostname === SCHEDULES_HOST) {
      return options.schedules === undefined
        ? refuse(request, 'schedule() is available to workflows only.')
        : schedules(request, url, options.schedules)
    }
    if (url.hostname === KV_HOST) {
      return options.kv === undefined
        ? refuse(request, 'KV is available to workflows only.')
        : kv(request, url, options.kv)
    }
    if (url.hostname !== DISCORD_HOST) {
      // Even when granted: calls there would skip the checks below and the bot's rate limiter.
      return answersDiscordApi(url.hostname)
        ? refuse(request, `Call Discord's API on ${DISCORD_HOST}, not ${url.hostname}.`)
        : outbound(request, url)
    }
    if (!url.pathname.startsWith(DISCORD_API)) {
      return refuse(request, `${url.pathname} is not part of Discord's v10 REST API.`)
    }
    const route = `/${url.pathname.slice(DISCORD_API.length)}` as const
    // discord.js encodes path segments, such as `@original` as `%40original`; templates do not.
    const segments = route.split('/').map(decodeSegment)
    if (segments.some((segment) => segment === undefined || segment.includes('/'))) {
      return refuse(request, `${url.pathname} is not a valid path.`)
    }
    return discord(request, url, segments.join('/'), route)
  }
}
