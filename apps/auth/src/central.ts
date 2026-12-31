/**
 * Central on Cloudflare: the `/mcp`, `/voice`, and `/workflows/*` front the Node server's central
 * tier served on GKE. It checks each agent request's relay token and the bot token's shape,
 * records the agent call in storage so bot hosts bring the bot online, and forwards the request,
 * the voice socket, or the workflow route to the bot host that owns the bot, through the
 * Cloudflare Tunnel. It holds no bot tokens. apps/docs/research/central-on-workers.md has the
 * design.
 */
import {
  AGENT_NAME,
  handleRoute,
  ROUTE_PREFIX,
  readBody,
  routePath,
  type ServeRoute,
} from '@textile/isolate/cloud'
import type { createDiscordLogin } from '@textile/login'
import type { ChangeSource, Storage } from '@textile/storage'
import { DASHBOARD_PREFIX, type Dashboard, segmentsOf } from './dashboard.ts'
import { botIdFromToken, handoffSealer, ownerOf, tokenMark } from './hosts.ts'
import type { Servers } from './servers.ts'

/** Where agents open the voice WebSocket, on the same origin as `/mcp`. */
export const VOICE_PATH = '/voice'
const MCP_PATH = '/mcp'
/** Where a person's own agent connects to its bot, as `/agents/<name>` (scripts/agent.mjs). */
const AGENTS_PREFIX = '/agents/'
const HEALTH_PATHS = ['/health/live', '/health/ready']
const SWITCHING_PROTOCOLS = 101
const SERVER_ERROR = 500
/** Cloudflare's answer for a Tunnel with no connection to it (error 1033). */
const TUNNEL_DOWN = 530
/** The largest MCP request body read here: the MCP SDK's `DEFAULT_MAX_REQUEST_BODY_SIZE`. */
export const MCP_BODY_LIMIT_BYTES = 4 * 1024 * 1024
const PAYLOAD_TOO_LARGE = 413
/** The body read runs to the limit or the end; nothing cancels it. */
const NEVER = new AbortController().signal

/**
 * The Discord user ID of the human whose login was checked. Always replaced, so a client can't
 * name someone else; bot hosts read it only from requests carrying the shared secret.
 */
const ACTOR_HEADER = 'x-discord-mcp-actor'
/**
 * The client grant of the agent opening a voice socket. Its bot host holds the socket from then on,
 * out of central's sight, so the host checks the grant again while it's open. Always replaced, too.
 */
const GRANT_HEADER = 'x-discord-mcp-grant'

/** Hop-by-hop and caller-only headers, which never go on to a bot host or back. */
const NOT_FORWARDED = [
  'connection',
  'content-length',
  'cookie',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

/** How long an agent call keeps its bot online, as bot hosts' `IDLE_TIMEOUT_MS`. */
export const IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000

type Login = ReturnType<typeof createDiscordLogin>
/** The request's `ctx.waitUntil`, which keeps work alive past the response. */
type WaitUntil = (promise: Promise<unknown>) => void

export interface CentralSettings {
  /**
   * Each bot host's name, exactly as the bot hosts' own `BOT_HOSTS` lists it, so both sides pick
   * the same owner, mapped to the URL this Worker reaches that host at through the Tunnel.
   */
  readonly hosts: Readonly<Record<string, string>>
  /** `BOT_HOST_SECRET`, which proves to bot hosts that a request came through central. */
  readonly secret: string
  /** The Cloudflare Access service token guarding the bot hosts' Tunnel hostnames, if any. */
  readonly access?: { readonly clientId: string; readonly clientSecret: string } | undefined
  /** Browser origins besides this one that may call `/mcp` and `/voice`. */
  readonly allowedOrigins: ReadonlyArray<string>
  /** The public origin, which a workflow route's handler sees its caller's URL under. */
  readonly publicBaseUrl: string
  readonly authorize: Login['authorize']
  /**
   * Records an agent call, so the bot comes online whether or not its owner answers, and links
   * the bot to the person whose login made it. Never rejects: a failure is logged
   * (`recordAgentCalls`), so awaiting it never fails a call.
   */
  readonly record?:
    | ((
        botId: string,
        token: string,
        actorId: string | undefined,
        verified: boolean,
        grantId: string | undefined,
      ) => Promise<void>)
    | undefined
  /**
   * Read the bot's team from Discord again if it's stale, so its members see it in the dashboard.
   * Run in the background with each recorded call, never delaying it.
   */
  readonly refreshTeam?: ((botId: string) => Promise<void>) | undefined
  /**
   * The tools this Worker runs itself, loaded on first use. A `tools/call` for one of them runs
   * here; every other MCP message goes to the bot's owner. Without it, every message does.
   */
  readonly tools?: (() => Promise<LocalTools>) | undefined
  /** The dashboard's API, served at `/api/dashboard/*` to signed-in people. */
  readonly dashboard?: Dashboard | undefined
  /** The settings panels' part of it, below `servers`, which only the site's own sessions reach. */
  readonly servers?: Servers | undefined
}

/** Tools central runs itself: their names, and how one MCP request runs as a bot. */
export interface LocalTools {
  /**
   * Whether this Worker answers the MCP message in `body`, a `POST`'s, or, with no body, a
   * request of another method.
   */
  readonly serves: (body: string | undefined) => boolean
  readonly run: (request: Request, admitted: Admitted) => Promise<Response>
  /** Open the socket that connects the agent `name` to its bot, whose workflows then reach it. */
  readonly connect: (request: Request, name: string, admitted: Admitted) => Promise<Response>
}

/** An MCP request central let in: the bot its token names, and the person whose login it is. */
export interface Admitted {
  readonly token: string
  readonly botId: string
  readonly actorId: string | undefined
  /** The client grant of the agent that sent it, where the login keeps them. */
  readonly grantId: string | undefined
  /** Call once Discord has accepted the token, to record the call as checked. */
  readonly verified?: () => void
}

/** The tool a single JSON-RPC `tools/call` names, or undefined for any other body. */
export const toolCalled = (body: string): string | undefined => {
  try {
    const message: unknown = JSON.parse(body)
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return undefined
    if (!('method' in message) || message.method !== 'tools/call') return undefined
    if (!('params' in message) || typeof message.params !== 'object' || message.params === null) {
      return undefined
    }
    return 'name' in message.params && typeof message.params.name === 'string'
      ? message.params.name
      : undefined
  } catch {
    return undefined
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })

/** The site's session on an agent's path: it's no agent, so nobody could see or revoke it there. */
const siteSession = () => json(403, { error: 'site_session' })

const invalidBot = () =>
  json(403, {
    error: 'invalid_bot_token',
    error_description: 'Supply a valid bot token in X-Discord-Bot-Token.',
  })

/** A body past the limit, answered as the MCP SDK answers it. */
const tooLarge = () =>
  json(PAYLOAD_TOO_LARGE, {
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message: `Payload Too Large: Request body must not exceed ${MCP_BODY_LIMIT_BYTES} bytes`,
    },
    id: null,
  })

/**
 * An MCP request's body, read only up to the limit the SDK would apply, so an oversized one is
 * never buffered whole, and decoded as `request.text()` decodes it, dropping a byte order mark.
 * Past the limit, the answer to send instead.
 */
const mcpBody = async (request: Request) => {
  const bytes = await readBody(request, NEVER, MCP_BODY_LIMIT_BYTES)
  return typeof bytes === 'number' ? tooLarge() : new TextDecoder().decode(bytes)
}

/** Retry soon: the bot's owner is unreachable or the hosts are changing. */
const moving = (error: string) => json(503, { error }, { 'retry-after': '1' })

/** The host refused central's secret, not the caller's login. Passed on, a 401 would send every client to log in again. */
const rejectedCentral = () => json(502, { error: 'bot_host_rejected_central' })

/**
 * Whether Cloudflare answered a workflow route for the hop rather than the bot host, which is
 * worth a retry. Errors Cloudflare generates carry `cf-error-type` or `cf-error-origin`, which
 * errors from an origin never do. `cloudflared` reaching no pod answers 502 in HTML, while bot
 * hosts answer their own errors in JSON, so a 5xx in anything else counts too. A bare 530 doesn't:
 * a workflow may answer one itself.
 */
const routeHopFailed = ({ status, headers }: Response) =>
  status >= SERVER_ERROR &&
  (headers.has('cf-error-type') ||
    headers.has('cf-error-origin') ||
    !(headers.get('content-type') ?? '').startsWith('application/json'))

/**
 * Whether Cloudflare answered `/mcp` or `/voice` for the hop: as for a route, or a 530 from a
 * Tunnel with no connection (error 1033), even in JSON, since bot hosts never answer 530 there.
 */
const hopFailed = (response: Response) =>
  response.status === TUNNEL_DOWN || routeHopFailed(response)

const isRedirect = (status: number) => status >= 300 && status < 400

const allowedOrigin = (request: Request, origins: ReadonlyArray<string>) => {
  const origin = request.headers.get('origin')
  return origin === null || origin === new URL(request.url).origin || origins.includes(origin)
}

/** `headers` without what stays on this hop. */
const forwardable = (headers: Headers) => {
  const kept = new Headers(headers)
  for (const name of NOT_FORWARDED) kept.delete(name)
  return kept
}

/**
 * Records a call with a bot's token in storage, which keeps the bot online: bot hosts follow
 * storage, so central never asks one to. The token goes along sealed for bot hosts, in case one
 * must bring the bot online with it. The call also links the bot to its actor, which lists it in
 * their dashboard while the token stays stored, and to the agent that made it, by its client grant.
 * Rejects when storage can't record it.
 */
export const callRecorder = (
  storage: () => Promise<Pick<Storage, 'useBot' | 'linkBot'>>,
  secret: string,
) => {
  const seal = handoffSealer(secret)
  // `verified`: the token was checked with Discord as the bot's, so a later unchecked call
  // won't replace its request. A new token is logged as the actor's change, made `via` an agent or
  // the dashboard, once a bot host checks and stores it.
  return async (
    botId: string,
    token: string,
    actorId: string | undefined,
    verified = false,
    via: ChangeSource = 'agent',
    grantId?: string,
  ) => {
    const [mark, handoff, stored] = await Promise.all([
      tokenMark(token),
      seal(botId, token),
      storage(),
    ])
    const by = actorId === undefined ? undefined : { actorId, via }
    await Promise.all([
      stored.useBot(botId, mark, handoff, Date.now() + IDLE_TIMEOUT_MS, verified, by),
      actorId === undefined ? undefined : stored.linkBot(actorId, botId, mark, grantId),
    ])
  }
}

/** Records each agent call as `callRecorder` does, logging a failure, never failing the call. */
export const recordAgentCalls =
  (record: ReturnType<typeof callRecorder>, log: (message: string) => void) =>
  async (
    botId: string,
    token: string,
    actorId: string | undefined,
    verified = false,
    grantId?: string,
  ) => {
    try {
      await record(botId, token, actorId, verified, 'agent', grantId)
    } catch (cause) {
      log(
        `Recording an agent call for bot ${botId} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  }

export const createCentral = ({
  hosts,
  secret,
  access,
  allowedOrigins,
  publicBaseUrl,
  authorize,
  record,
  refreshTeam,
  tools,
  dashboard,
  servers,
}: CentralSettings) => {
  const names = Object.keys(hosts)

  /** The relay login and the bot token, or why the request is refused. */
  const admit = async (request: Request): Promise<Admitted | Response> => {
    const authenticated = await authorize(request)
    if (authenticated instanceof Response) {
      authenticated.headers.set('cache-control', 'no-store')
      return authenticated
    }
    if (authenticated.extra?.site === true) return siteSession()
    const token = request.headers.get('x-discord-bot-token')
    if (token === null || !/^\S+$/.test(token)) return invalidBot()
    const botId = botIdFromToken(token)
    if (botId === undefined) return invalidBot()
    const { discordUserId, grantId } = authenticated.extra ?? {}
    return {
      token,
      botId,
      actorId: typeof discordUserId === 'string' ? discordUserId : undefined,
      grantId: typeof grantId === 'string' ? grantId : undefined,
    }
  }

  /** `headers` as the owner of the bot takes them: central's secret, and the checked actor. */
  const toHost = (headers: Headers, actorId: string | undefined) => {
    const sent = forwardable(headers)
    sent.delete(ACTOR_HEADER)
    sent.delete(GRANT_HEADER)
    if (actorId !== undefined) sent.set(ACTOR_HEADER, actorId)
    sent.set('authorization', `Bearer ${secret}`)
    if (access !== undefined) {
      sent.set('cf-access-client-id', access.clientId)
      sent.set('cf-access-client-secret', access.clientSecret)
    }
    return sent
  }

  /** The URL the bot's owner is reached at, or undefined while there is none. */
  const ownerUrl = async (botId: string) => {
    const owner = await ownerOf(names, botId)
    return owner === undefined ? undefined : hosts[owner]
  }

  const mcp = async (request: Request, waitUntil: WaitUntil) => {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
          'access-control-allow-headers':
            'Authorization, X-Discord-Bot-Token, Content-Type, Accept, MCP-Method, MCP-Protocol-Version, MCP-Name, MCP-Session-Id, Last-Event-Id',
          'cache-control': 'no-store',
        },
      })
    }
    const admitted = await admit(request)
    if (admitted instanceof Response) return admitted
    /** Record the call; the bot's team is read again in the background, never delaying it. */
    const recordAs = (verified: boolean) => {
      // A team read that fails leaves the team as it was; it never fails the call.
      if (refreshTeam !== undefined) waitUntil(refreshTeam(admitted.botId).catch(() => {}))
      const { botId, token, actorId, grantId } = admitted
      return record?.(botId, token, actorId, verified, grantId)
    }
    // Read only when some tool runs here, since which message it is decides where it runs.
    const body =
      tools !== undefined && request.method === 'POST' ? await mcpBody(request) : undefined
    if (body instanceof Response) return body
    if (tools !== undefined) {
      const local = await tools()
      if (local.serves(body)) {
        // Run here, the call is recorded once the broker has checked its token with Discord, so a
        // token Discord accepted can't be displaced in the queue by a later call with an old one.
        return local.run(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
            ...(body === undefined ? {} : { body }),
          }),
          {
            ...admitted,
            // In the background, kept alive past the response and never delaying it.
            verified: () => {
              const recorded = recordAs(true)
              if (recorded !== undefined) waitUntil(recorded)
            },
          },
        )
      }
    }
    // A bot host checks the token itself, and may store a new one at once, so the call is recorded
    // first, unchecked, and before the host has it: storage keeps who brought a new token only
    // while it isn't the stored one.
    await recordAs(false)
    const owner = await ownerUrl(admitted.botId)
    if (owner === undefined) return moving('bot_host_unavailable')
    let response: Response
    try {
      response = await fetch(`${owner}${MCP_PATH}`, {
        method: request.method,
        headers: toHost(request.headers, admitted.actorId),
        body: body ?? request.body,
        redirect: 'manual',
      })
    } catch {
      return moving('bot_host_unavailable')
    }
    if (response.status === 401) {
      await response.body?.cancel()
      return rejectedCentral()
    }
    if (hopFailed(response)) {
      await response.body?.cancel()
      return moving('bot_host_unavailable')
    }
    return new Response(response.body, {
      status: response.status,
      headers: forwardable(response.headers),
    })
  }

  /**
   * A person's own agent connecting: the same checks as `/mcp`, then a socket to the bot's broker
   * object. Only where this Worker runs tools itself, since the broker holds the sockets.
   */
  const agent = async (request: Request, name: string, waitUntil: WaitUntil) => {
    if (tools === undefined || !AGENT_NAME.test(name)) return json(404, { error: 'not_found' })
    const admitted = await admit(request)
    if (admitted instanceof Response) return admitted
    const { botId, token, actorId, grantId } = admitted
    return (await tools()).connect(request, name, {
      ...admitted,
      verified: () => {
        const recorded = record?.(botId, token, actorId, true, grantId)
        if (recorded !== undefined) waitUntil(recorded)
      },
    })
  }

  /**
   * The voice socket: the same checks as `/mcp`, then the owner's answer to the upgrade is
   * returned as it is, so its WebSocket joins the agent's and no frame passes through JavaScript.
   */
  const voice = async (request: Request, waitUntil: WaitUntil) => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return json(426, { error: 'upgrade_required' }, { upgrade: 'websocket' })
    }
    const admitted = await admit(request)
    if (admitted instanceof Response) return admitted
    const owner = await ownerUrl(admitted.botId)
    if (owner === undefined) return moving('bot_host_unavailable')
    const headers = toHost(request.headers, admitted.actorId)
    headers.set('upgrade', 'websocket')
    if (admitted.grantId !== undefined) headers.set(GRANT_HEADER, admitted.grantId)
    let response: Response
    try {
      // Never followed: a redirect would carry the bot token and the Access token elsewhere.
      response = await fetch(`${owner}${VOICE_PATH}${new URL(request.url).search}`, {
        headers,
        redirect: 'manual',
      })
    } catch {
      return moving('bot_host_unavailable')
    }
    // The handshake completed: the host checked the token with Discord, and the response carries its
    // WebSocket. An agent that only uses voice makes no other call, so this one is recorded.
    if (response.status === SWITCHING_PROTOCOLS) {
      const { botId, token, actorId, grantId } = admitted
      const recorded = record?.(botId, token, actorId, true, grantId)
      if (recorded !== undefined) waitUntil(recorded)
      return response
    }
    if (response.status === 401) {
      await response.body?.cancel()
      return rejectedCentral()
    }
    if (isRedirect(response.status)) {
      await response.body?.cancel()
      return json(502, { error: 'bot_host_redirected' })
    }
    if (hopFailed(response)) {
      await response.body?.cancel()
      return moving('bot_host_unavailable')
    }
    const passed = new Headers({ 'cache-control': 'no-store' })
    for (const name of ['content-type', 'retry-after']) {
      const value = response.headers.get(name)
      if (value !== null) passed.set(name, value)
    }
    return new Response(response.body, { status: response.status, headers: passed })
  }

  /**
   * A workflow route, already read and bounded, goes to the bot's owner as JSON, so its caller's
   * own `Authorization` header and the public URL reach the workflow beside central's secret.
   */
  const route: ServeRoute = async (botId, name, inbound, signal) => {
    const owner = await ownerUrl(botId)
    if (owner === undefined) return moving('bot_host_unavailable')
    let response: Response
    try {
      response = await fetch(`${owner}${routePath(botId, name)}`, {
        method: 'POST',
        headers: toHost(new Headers({ 'content-type': 'application/json' }), undefined),
        body: JSON.stringify(inbound),
        // A workflow may answer with a redirect status, which reaches its caller unfollowed.
        redirect: 'manual',
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw error
      return moving('bot_host_unavailable')
    }
    if (!routeHopFailed(response)) return response
    await response.body?.cancel()
    return moving('bot_host_unavailable')
  }

  /** A dashboard API request. Only a login with a Discord user gets an answer. */
  const dashboardApi = async (request: Request, served: Dashboard) => {
    const authenticated = await authorize(request)
    if (authenticated instanceof Response) {
      authenticated.headers.set('cache-control', 'no-store')
      return authenticated
    }
    const userId = authenticated.extra?.discordUserId
    if (typeof userId !== 'string') return json(403, { error: 'no_discord_user' })
    const [section, ...path] = segmentsOf(new URL(request.url).pathname) ?? []
    if (section === 'servers' && servers !== undefined) {
      // An agent was let act for the person's bots, not in the servers they manage.
      return authenticated.extra?.site === true
        ? servers.serve(request, path, userId)
        : json(403, { error: 'site_only' })
    }
    return served.serve(request, userId)
  }

  return {
    /** Answers central's own paths; undefined for any other, which the auth server serves. */
    fetch: async (request: Request, waitUntil: WaitUntil): Promise<Response | undefined> => {
      const { pathname } = new URL(request.url)
      if (HEALTH_PATHS.includes(pathname)) return json(200, { ok: true })
      // Anyone may call a route; each workflow authenticates its own callers.
      if (pathname.startsWith(ROUTE_PREFIX)) return handleRoute(request, publicBaseUrl, route)
      if (pathname.startsWith(DASHBOARD_PREFIX) && dashboard !== undefined) {
        // Only the site calls it, through its binding, so no browser origin may.
        if (request.headers.has('origin')) return json(403, { error: 'invalid_origin' })
        return dashboardApi(request, dashboard)
      }
      const connecting = pathname.startsWith(AGENTS_PREFIX)
      if (pathname !== MCP_PATH && pathname !== VOICE_PATH && !connecting) return undefined
      if (!allowedOrigin(request, allowedOrigins)) return json(403, { error: 'invalid_origin' })
      if (connecting) return agent(request, pathname.slice(AGENTS_PREFIX.length), waitUntil)
      if (pathname === VOICE_PATH) return voice(request, waitUntil)
      const response = await mcp(request, waitUntil)
      const origin = request.headers.get('origin')
      if (origin === null) return response
      const answered = new Response(response.body, response)
      answered.headers.set('access-control-allow-origin', origin)
      answered.headers.set(
        'access-control-expose-headers',
        'WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id, Retry-After',
      )
      answered.headers.append('vary', 'Origin')
      return answered
    },
  }
}
