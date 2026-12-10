// Inbound workflow routes as their anonymous callers see them. Workers-safe: central serves them
// in Node, and the dispatch Worker (apps/dispatch) on Cloudflare.
import { ACTIVITY_USER_HEADER } from './activities.ts'
import type { RouteRequest } from './isolate-host.ts'

/** A workflow's name, unique per bot. */
export const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
const SNOWFLAKE = /^\d{17,20}$/
/** How long a fetch handler may take. Webhook senders give up after about ten seconds. */
export const ROUTE_TIMEOUT_MS = 10_000
/** The largest request body a route accepts. Webhook payloads are small. */
export const ROUTE_BODY_LIMIT_BYTES = 1024 * 1024
/**
 * Route requests one bot may have waiting or running. Callers are anonymous, so more are turned
 * away rather than queued.
 */
export const ROUTE_REQUESTS_PER_BOT = 8
/**
 * Inbound HTTP routes live under this prefix, which no built-in endpoint uses, so a route can
 * never shadow one.
 */
export const ROUTE_PREFIX = '/workflows/'
/** A workflow's route, namespaced by its bot. Any path below it reaches the same workflow. */
export const routePath = (botId: string, name: string) => `${ROUTE_PREFIX}${botId}/${name}`

/**
 * Answers a request to the route of the bot's workflow `name`, wherever it runs. `signal` aborts
 * once the caller's deadline passes.
 */
export type ServeRoute = (
  botId: string,
  name: string,
  request: RouteRequest,
  signal: AbortSignal,
) => Promise<Response>

/**
 * Hop-by-hop and framing headers, which `fetch` sets or rejects, the caller's cookies, and the
 * Activity user header, which only Textile sets, once it verified the user.
 */
export const NOT_FORWARDED = [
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
  ACTIVITY_USER_HEADER,
]

/** How long a route's caller may take to send its body and get an answer: the run, plus a slot. */
export const ROUTE_DEADLINE_MS = ROUTE_TIMEOUT_MS + 5_000

/** The bot and workflow a path names: `/workflows/<bot ID>/<name>`, or any path below it. */
export const routeOf = (pathname: string) => {
  if (!pathname.startsWith(ROUTE_PREFIX)) return undefined
  const [botId = '', name = ''] = pathname.slice(ROUTE_PREFIX.length).split('/')
  return SNOWFLAKE.test(botId) && WORKFLOW_NAME.test(name) ? { botId, name } : undefined
}

/** A bare error status for a route's anonymous caller. */
export const refuseRoute = (
  status: number,
  error: string,
  headers: Record<string, string> = {},
): Response => Response.json({ error }, { status, headers })

/** A fetch handler's answer, rebuilt from its untrusted result, or undefined when malformed. */
export const answer = (result: unknown): Response | undefined => {
  if (typeof result !== 'object' || result === null) return undefined
  const { status, contentType, body } = result as Record<string, unknown>
  if (typeof status !== 'number' || typeof body !== 'string') return undefined
  if (contentType !== null && typeof contentType !== 'string') return undefined
  const bytes = Buffer.from(body, 'base64')
  try {
    // Throws on a status outside 200–599, a body on a bodyless status, or a malformed type.
    return new Response(bytes.length === 0 ? null : new Uint8Array(bytes), {
      status,
      headers: contentType === null ? {} : { 'content-type': contentType },
    })
  } catch {
    return undefined
  }
}

/**
 * The request's body, or why it was refused: past `limit` bytes, or not sent in time. A late
 * upload is cancelled, which drops its connection.
 */
export const readBody = async (
  request: Request,
  signal: AbortSignal,
  limit = ROUTE_BODY_LIMIT_BYTES,
) => {
  if (Number(request.headers.get('content-length') ?? 0) > limit) return 413
  if (request.body === null) return Buffer.alloc(0)
  const reader = request.body.getReader()
  const stop = () => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', stop, { once: true })
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (signal.aborted) return 408
      if (done) return Buffer.concat(chunks)
      size += value.byteLength
      if (size > limit) return 413
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', stop)
    reader.releaseLock()
  }
}

/**
 * A route's answer as its caller sees it: the status, the body, and its type, nothing else.
 * Routes share the platform's origin, so a workflow can't set cookies or headers on it, and the
 * sandbox policy keeps a page it serves from scripting the platform.
 */
const publicResponse = (response: Response) => {
  const headers = new Headers({
    'cache-control': 'no-store',
    'content-security-policy': 'sandbox',
    'x-content-type-options': 'nosniff',
  })
  for (const name of ['content-type', 'retry-after']) {
    const value = response.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers })
}

/**
 * Serve an inbound workflow route. Callers are anonymous: the body is bounded, the whole exchange
 * has a deadline, and failures answer a bare status. `publicBaseUrl` gives the workflow the URL
 * its caller used, which some webhook signatures cover.
 */
export const handleRoute = (
  request: Request,
  publicBaseUrl: string,
  serve: ServeRoute | undefined,
): Promise<Response> => {
  const url = new URL(request.url)
  const route = routeOf(url.pathname)
  if (route === undefined || serve === undefined) {
    return Promise.resolve(publicResponse(refuseRoute(404, 'not_found')))
  }
  return forwardRoute(
    request,
    route,
    new URL(`${url.pathname}${url.search}`, publicBaseUrl).href,
    serve,
  )
}

/**
 * Serve `request` with the fetch handler of the bot's workflow `route`, as `url`, under the same
 * bounds as a route. With `user`, an Activity's sign-in Textile verified, the handler gets that
 * Discord user's ID in `ACTIVITY_USER_HEADER` and not the access token it was verified by.
 */
export const forwardRoute = async (
  request: Request,
  route: { readonly botId: string; readonly name: string },
  url: string,
  serve: ServeRoute,
  user?: string,
): Promise<Response> => {
  const signal = AbortSignal.any([AbortSignal.timeout(ROUTE_DEADLINE_MS), request.signal])
  try {
    const body = await readBody(request, signal)
    if (typeof body === 'number') {
      return publicResponse(refuseRoute(body, body === 413 ? 'body_too_large' : 'timed_out'))
    }
    const headers = [...request.headers].filter(([name]) => !NOT_FORWARDED.includes(name))
    const response = await serve(
      route.botId,
      route.name,
      {
        method: request.method,
        url,
        headers:
          user === undefined
            ? headers
            : [
                ...headers.filter(([name]) => name !== 'authorization'),
                [ACTIVITY_USER_HEADER, user],
              ],
        body: body.toString('base64'),
      },
      signal,
    )
    return publicResponse(response)
  } catch {
    return publicResponse(
      refuseRoute(signal.aborted ? 504 : 400, signal.aborted ? 'timed_out' : 'bad_request'),
    )
  }
}
