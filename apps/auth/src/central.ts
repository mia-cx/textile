/**
 * Central on Cloudflare: the `/mcp`, `/voice`, and `/workflows/*` front the Node server's central
 * tier served on GKE. It checks each agent request's relay token, and either the shape of the bot
 * token it brings or, without one, whether the agent may act as its bot (`acting.ts`). It records
 * the agent call in storage so bot hosts bring the bot online, and forwards the request, the voice
 * socket, or the workflow route to the bot host that owns the bot, through the Cloudflare Tunnel.
 * It holds no bot tokens. apps/docs/research/central-on-workers.md has the design.
 */
import {
  AGENT_NAME,
  handleRoute,
  ROUTE_PREFIX,
  readBody,
  routePath,
  type ServeRoute,
  WORKFLOW_NAME,
} from '@textile/isolate/cloud'
import type { createDiscordLogin } from '@textile/login'
import type { ChangeSource, Storage } from '@textile/storage'
import type { Choice, GrantedAgent, Refused } from './acting.ts'
import { DASHBOARD_PREFIX, type Dashboard, segmentsOf } from './dashboard.ts'
import { botIdFromToken, handoffSealer, ownerOf, tokenMark } from './hosts.ts'
import type { Repositories, RepositoryRun } from './repositories.ts'
import type { Servers } from './servers.ts'

/** Where agents open the voice WebSocket, on the same origin as `/mcp`. */
export const VOICE_PATH = '/voice'
const MCP_PATH = '/mcp'
/** Where a person's own agent connects to its bot, as `/agents/<name>` (scripts/agent.mjs). */
const AGENTS_PREFIX = '/agents/'
/** Below it, where a workflow someone develops on their computer connects, as `dev/<workflow>`. */
export const DEV_PREFIX = 'dev/'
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
/**
 * The bot a request acts as when it brings no token: central checked that it may, and the bot host
 * acts with the token storage holds. Always replaced, like the actor.
 */
const BOT_HEADER = 'x-discord-mcp-bot'
const TOKEN_HEADER = 'x-discord-bot-token'
/**
 * How a request without a token names its bot, by application ID: a tool call in this argument, and
 * a voice or agent socket in this query parameter. An agent whose grant has one bot leaves it out.
 */
export const BOT_ID = 'bot_id'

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
   * Makes sure storage has this Worker's allowlist, which a socket is checked against while it's
   * open, so an old one there never ends the socket of someone added since. Never rejects.
   */
  readonly shareAllowlist?: (() => Promise<void>) | undefined
  /**
   * Records an agent call, so the bot comes online whether or not its owner answers, and links
   * the bot to the person whose login made it. Never rejects: a failure is logged
   * (`recordAgentCalls`), so awaiting it never fails a call.
   */
  readonly record?: ((admitted: Admitted, verified: boolean) => Promise<void>) | undefined
  /**
   * Read the bot's team from Discord again if it's stale, so its members see it in the dashboard.
   * Run in the background with each recorded call, never delaying it.
   */
  readonly refreshTeam?: ((botId: string) => Promise<void>) | undefined
  /**
   * The tools, run by this Worker itself and loaded on first use. It then answers every MCP message
   * but a voice tool's call, which goes to the bot's owner. Without it, every message does.
   */
  readonly tools?: (() => Promise<LocalTools>) | undefined
  /** The dashboard's API, served at `/api/dashboard/*` to people signed in on the site. */
  readonly dashboard?: Dashboard | undefined
  /** The settings panels' part of it, below `servers`. */
  readonly servers?: Servers | undefined
  /** Lets in deploys from the GitHub repositories bots trust. Needs `tools`. */
  readonly repositories?: Pick<Repositories, 'admit'> | undefined
}

/** The tools central runs itself: which messages they answer, and how one runs as a bot. */
export interface LocalTools {
  /**
   * Whether this Worker answers the MCP message in `body`, a `POST`'s, or, with no body, a
   * request of another method.
   */
  readonly serves: (body: string | undefined) => boolean
  /**
   * Why a request that goes on to a bot host is refused first, if its token is. A bot host checks
   * tokens too, but doesn't count how many bad ones a person sent.
   */
  readonly check: (admitted: Admitted) => Promise<Response | undefined>
  readonly run: (request: Request, admitted: Admitted) => Promise<Response>
  /** Answer an MCP request of a deploy from GitHub, with only the tools and limit a deploy has. */
  readonly runDeploy: (
    request: Request,
    run: RepositoryRun,
    publicBaseUrl: string,
  ) => Promise<Response>
  /**
   * Open the socket that connects the agent `name` to its bot, whose workflows then reach it, or
   * `dev/<workflow>`, whose runs then go to the person's computer.
   */
  readonly connect: (request: Request, name: string, admitted: Admitted) => Promise<Response>
  /** The bot an agent that sent no bot token acts as, or why it may not (`acting.ts`). */
  readonly choose: (agent: GrantedAgent, asked: unknown) => Promise<Choice>
  /**
   * Answer an MCP request as no bot: what tools there are, and which bots `agent` may act as. Any
   * tool call in it is refused, as `refused` says.
   */
  readonly runWithoutBot: (
    request: Request,
    agent: GrantedAgent,
    refused?: Refused,
  ) => Promise<Response>
}

/** Who sent a request: the person whose login it is, and their agent's client grant, where kept. */
interface Agent {
  readonly actorId: string | undefined
  readonly grantId: string | undefined
}

/** A request central let in, and the bot it acts as. */
export type Admitted = {
  readonly botId: string
  /** Call once Discord has accepted the token, to record the call as checked. */
  readonly verified?: () => void
} & (
  | (Agent & { readonly token: string })
  // Without a token, its grant let it act as the bot, with the token storage holds.
  | (GrantedAgent & { readonly token: undefined })
)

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

/** The bot a `tools/call` in `body` names, and the body without that argument, as tools take it. */
const botNamedIn = (body: string): { readonly asked: unknown; readonly body: string } => {
  const message = JSON.parse(body) as { params: { arguments?: unknown } }
  const given = message.params.arguments
  if (typeof given !== 'object' || given === null || !(BOT_ID in given)) {
    return { asked: undefined, body }
  }
  const { [BOT_ID]: asked, ...rest } = given
  return {
    asked,
    body: JSON.stringify({ ...message, params: { ...message.params, arguments: rest } }),
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })

/** Why an agent may not act, as its script or its MCP client reads it. */
export const refusal = ({ status, error, message, retryAfter }: Refused): Response =>
  json(
    status,
    { error, error_description: message },
    retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) },
  )

/** The site's session on an agent's path: it's no agent, so nobody could see or revoke it there. */
const siteSession = () => json(403, { error: 'site_session' })
/** An agent's login on the site's path: it was let act as some bots, not as its person. */
const siteOnly = () => json(403, { error: 'site_only' })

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

/** `request` again with `body`, which was read from it. */
const withBody = ({ url, method, headers }: Request, body: string | undefined) =>
  new Request(url, { method, headers, ...(body === undefined ? {} : { body }) })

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

/**
 * Records each agent call, as `callRecorder` does one that brought a token. One that didn't keeps its
 * bot online on the stored token, and links nobody to it. A failure is logged, never failing the call.
 */
export const recordAgentCalls =
  (
    storage: () => Promise<Pick<Storage, 'useGrantedBot'>>,
    record: ReturnType<typeof callRecorder>,
    log: (message: string) => void,
  ) =>
  async (admitted: Admitted, verified: boolean) => {
    const { botId } = admitted
    try {
      if (admitted.token === undefined) {
        const { grantId, actorId } = admitted
        const stored = await storage()
        await stored.useGrantedBot(grantId, actorId, botId, Date.now() + IDLE_TIMEOUT_MS)
      } else {
        const { token, actorId, grantId } = admitted
        await record(botId, token, actorId, verified, 'agent', grantId)
      }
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
  shareAllowlist,
  record,
  refreshTeam,
  tools,
  dashboard,
  servers,
  repositories,
}: CentralSettings) => {
  const names = Object.keys(hosts)

  /** The agent the relay login is, or why the request is refused. */
  const signIn = async (request: Request): Promise<Agent | Response> => {
    const authenticated = await authorize(request)
    if (authenticated instanceof Response) {
      authenticated.headers.set('cache-control', 'no-store')
      return authenticated
    }
    if (authenticated.extra?.site === true) return siteSession()
    const { discordUserId, grantId } = authenticated.extra ?? {}
    return {
      actorId: typeof discordUserId === 'string' ? discordUserId : undefined,
      grantId: typeof grantId === 'string' ? grantId : undefined,
    }
  }

  /** Let `agent` in as the bot `token` names, which whoever acts with it checks with Discord. */
  const byToken = (agent: Agent, token: string): Admitted | Response => {
    const botId = /^\S+$/.test(token) ? botIdFromToken(token) : undefined
    return botId === undefined ? invalidBot() : { ...agent, token, botId }
  }

  /**
   * What an agent that sent no token goes by: its client grant, and the tools that check it. Where
   * either is missing, only a bot token lets anyone in.
   */
  const byGrant = async ({ actorId, grantId }: Agent) => {
    const local = await tools?.()
    return local === undefined || actorId === undefined || grantId === undefined
      ? invalidBot()
      : { local, agent: { actorId, grantId } }
  }

  /** Let a voice or agent socket in: by its bot token, or as the bot its query names. */
  const admit = async (request: Request): Promise<Admitted | Response> => {
    const signedIn = await signIn(request)
    if (signedIn instanceof Response) return signedIn
    await shareAllowlist?.()
    const token = request.headers.get(TOKEN_HEADER)
    if (token !== null) return byToken(signedIn, token)
    const granted = await byGrant(signedIn)
    if (granted instanceof Response) return granted
    const { local, agent } = granted
    const asked = new URL(request.url).searchParams.get(BOT_ID) ?? undefined
    const choice = await local.choose(agent, asked)
    return 'refused' in choice
      ? refusal(choice.refused)
      : { ...agent, token: undefined, botId: choice.botId }
  }

  /**
   * `headers` as the owner of the bot takes them: central's secret, the checked actor, and the bot
   * itself when the request brought no token. A workflow route is `admitted` by nobody.
   */
  const toHost = (headers: Headers, admitted: Admitted | undefined) => {
    const sent = forwardable(headers)
    for (const name of [ACTOR_HEADER, GRANT_HEADER, BOT_HEADER]) sent.delete(name)
    if (admitted?.actorId !== undefined) sent.set(ACTOR_HEADER, admitted.actorId)
    if (admitted !== undefined && admitted.token === undefined) sent.set(BOT_HEADER, admitted.botId)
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
    const run = await repositories?.admit(request)
    if (run !== undefined) return 'refused' in run ? refusal(run.refused) : mcpAsRun(request, run)
    const signedIn = await signIn(request)
    if (signedIn instanceof Response) return signedIn
    const token = request.headers.get(TOKEN_HEADER)
    if (token === null) return mcpByGrant(request, signedIn, waitUntil)
    const admitted = byToken(signedIn, token)
    if (admitted instanceof Response) return admitted
    // Read only when some tool runs here, since which message it is decides where it runs.
    const body =
      tools !== undefined && request.method === 'POST' ? await mcpBody(request) : undefined
    if (body instanceof Response) return body
    return mcpAs(request, body, admitted, waitUntil)
  }

  /** An MCP request of a deploy from GitHub, which acts as the one bot its token was made for. */
  const mcpAsRun = async (request: Request, run: RepositoryRun) => {
    if (tools === undefined) return invalidBot()
    const sent = request.method === 'POST' ? await mcpBody(request) : undefined
    if (sent instanceof Response) return sent
    const { asked, body } =
      sent === undefined || toolCalled(sent) === undefined
        ? { asked: undefined, body: sent }
        : botNamedIn(sent)
    if (asked !== undefined && asked !== run.botId) {
      return refusal({
        status: 403,
        error: 'bot_not_granted',
        message: `GitHub's token was made for bot ${run.botId}, not for the one this call names.`,
      })
    }
    return (await tools()).runDeploy(withBody(request, body), run, publicBaseUrl)
  }

  /**
   * An MCP request without a bot token. A tool call acts as the bot it names; its refusal is the
   * tool's own answer, which reaches the model in every client. Any other message needs no bot, so
   * listing the tools works before a bot is chosen.
   */
  const mcpByGrant = async (request: Request, signedIn: Agent, waitUntil: WaitUntil) => {
    const granted = await byGrant(signedIn)
    if (granted instanceof Response) return granted
    const { local, agent } = granted
    const sent = request.method === 'POST' ? await mcpBody(request) : undefined
    if (sent instanceof Response) return sent
    if (sent === undefined || toolCalled(sent) === undefined) {
      return local.runWithoutBot(withBody(request, sent), agent)
    }
    const { asked, body } = botNamedIn(sent)
    const choice = await local.choose(agent, asked)
    if ('refused' in choice) {
      return local.runWithoutBot(withBody(request, body), agent, choice.refused)
    }
    const admitted = { ...agent, token: undefined, botId: choice.botId }
    return mcpAs(request, body, admitted, waitUntil)
  }

  /** Run an MCP request as its bot: here, or on the bot host that owns it. */
  const mcpAs = async (
    request: Request,
    body: string | undefined,
    admitted: Admitted,
    waitUntil: WaitUntil,
  ) => {
    /** Record the call; the bot's team is read again in the background, never delaying it. */
    const recordAs = (verified: boolean) => {
      // A team read that fails leaves the team as it was; it never fails the call.
      if (refreshTeam !== undefined) waitUntil(refreshTeam(admitted.botId).catch(() => {}))
      return record?.(admitted, verified)
    }
    const local = await tools?.()
    if (local?.serves(body)) {
      // Run here, the call is recorded once the broker has checked its token with Discord, so a
      // token Discord accepted can't be displaced in the queue by a later call with an old one.
      return local.run(withBody(request, body), {
        ...admitted,
        // In the background, kept alive past the response and never delaying it.
        verified: () => {
          const recorded = recordAs(true)
          if (recorded !== undefined) waitUntil(recorded)
        },
      })
    }
    const refused = await local?.check(admitted)
    if (refused !== undefined) return refused
    // A bot host may store a new token at once, so the call is recorded before the host has it:
    // storage keeps who brought a new token only while it isn't the stored one.
    await recordAs(local !== undefined)
    const owner = await ownerUrl(admitted.botId)
    if (owner === undefined) return moving('bot_host_unavailable')
    let response: Response
    try {
      response = await fetch(`${owner}${MCP_PATH}`, {
        method: request.method,
        headers: toHost(request.headers, admitted),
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
   * A person's own agent connecting, or a workflow they develop on their computer: the same checks as
   * `/mcp`, then a socket to the bot's broker object. Only where this Worker runs tools itself,
   * since the broker holds the sockets.
   */
  const agent = async (request: Request, name: string, waitUntil: WaitUntil) => {
    const known = name.startsWith(DEV_PREFIX)
      ? WORKFLOW_NAME.test(name.slice(DEV_PREFIX.length))
      : AGENT_NAME.test(name)
    if (tools === undefined || !known) return json(404, { error: 'not_found' })
    const admitted = await admit(request)
    if (admitted instanceof Response) return admitted
    return (await tools()).connect(request, name, {
      ...admitted,
      verified: () => {
        const recorded = record?.(admitted, true)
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
    const refused = await (await tools?.())?.check(admitted)
    if (refused !== undefined) return refused
    const owner = await ownerUrl(admitted.botId)
    if (owner === undefined) return moving('bot_host_unavailable')
    const headers = toHost(request.headers, admitted)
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
      const recorded = record?.(admitted, true)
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

  /**
   * A dashboard API request. Only the site's own login gets an answer: an agent's names the bots it
   * may act as, and the dashboard would let it change every bot its person manages.
   */
  const dashboardApi = async (request: Request, served: Dashboard) => {
    const authenticated = await authorize(request)
    if (authenticated instanceof Response) {
      authenticated.headers.set('cache-control', 'no-store')
      return authenticated
    }
    if (authenticated.extra?.site !== true) return siteOnly()
    const { discordUserId: userId, username } = authenticated.extra
    if (typeof userId !== 'string') return json(403, { error: 'no_discord_user' })
    const [section, ...path] = segmentsOf(new URL(request.url).pathname) ?? []
    if (section === 'servers' && servers !== undefined) return servers.serve(request, path, userId)
    return served.serve(request, {
      id: userId,
      username: typeof username === 'string' ? username : undefined,
    })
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
