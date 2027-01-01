/**
 * Discord Activities, on their own hostname, `ACTIVITY_HOST`, so the code they serve never runs on
 * an origin that holds Textile's sessions. Each one lives at `/<bot ID>/<workflow name>/`, the
 * target of its application's root URL mapping: `api/token` signs its user in, the rest of `api/`
 * reaches the workflow's fetch handler as that user, and every other path serves its files. See
 * apps/docs/research/discord-activities.md.
 */
import {
  ACTIVITY_API_PREFIX,
  ACTIVITY_TOKEN_PATH,
  activityOf,
  forwardRoute,
  readBody,
  refuseRoute,
} from '@textile/isolate/cloud'
import type { EnabledRevision, Storage } from '@textile/storage'
import { scriptName } from './deploy.ts'
import { serveRoute } from './routes.ts'
import { botOf, type Caller, deployFromStorage, type Env, missingWorker, storageOf } from './run.ts'
import { checkRevision, RevisionRefused } from './terms.ts'

/** A sign-in's body, `{ "code": "..." }`, is far smaller. */
const SIGN_IN_BODY_LIMIT_BYTES = 4 * 1024
const SIGN_IN_TIMEOUT_MS = 10_000
/** The CPU a file's request may take: the runtime only hands it to its static assets. */
const FILE_CPU_MS = 50
/** What a file's request keeps of its caller's headers: what decides which bytes it gets. */
const FILE_HEADERS = ['accept', 'if-modified-since', 'if-none-match', 'range']
const READS = new Set(['GET', 'HEAD'])
const BEARER = /^Bearer\s+(\S+)$/i
const NO_GRANTS = { operations: [], families: [], hosts: [], agents: [] }

/** Trade the Activity's `authorize()` code for an access token, in the bot's `Bot` object. */
const signIn = async (env: Env, botId: string, request: Request, caller: Caller) => {
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: { allow: 'POST' } })
  const body = await readBody(
    request,
    AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    SIGN_IN_BODY_LIMIT_BYTES,
  )
  if (typeof body === 'number') return refuseRoute(body, 'bad_request')
  let code: unknown
  try {
    code = (JSON.parse(body.toString()) as { code?: unknown }).code
  } catch {
    return refuseRoute(400, 'invalid_request')
  }
  const { status, body: answer, retryAfter } = await botOf(env, botId).signIn(botId, code, caller)
  return Response.json(answer, {
    status,
    headers: {
      'cache-control': 'no-store',
      ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }),
    },
  })
}

/** Where the Activity's own static assets live, as its user Worker sees them. */
const ASSETS_ORIGIN = 'https://activity.internal'

/**
 * Public path `to` written relative to `from`, the path the browser asked for: `./help/` from
 * `/b/n/help`, `../guide` from `/b/n/guide/`. Discord's proxy serves the Activity at its own root,
 * so only a relative `Location` resolves right both there and opened directly on the Activity host.
 * Both paths lie inside the Activity, so the climb never leaves it.
 */
const relativeLocation = (from: string, to: string) => {
  const directories = from.split('/').slice(0, -1)
  const segments = to.split('/')
  let shared = 0
  while (
    shared < directories.length &&
    shared < segments.length - 1 &&
    directories[shared] === segments[shared]
  ) {
    shared += 1
  }
  const up = directories.length - shared
  return `${up === 0 ? './' : '../'.repeat(up)}${segments.slice(shared).join('/')}`
}

/**
 * The Activity's file at `path` and `search`, from its user Worker's static assets, uploading the
 * user Worker first when the namespace lacks it. The run it starts may call nothing. A redirect
 * the assets answer, such as `help` to `help/`, goes back to the browser under the Activity's
 * public path, `root`, so relative URLs in the page it lands on resolve inside its directory.
 */
const serveFile = async (
  env: Env,
  storage: Storage,
  revision: EnabledRevision,
  request: Request,
  { root, path, search }: { readonly root: string; readonly path: string; readonly search: string },
) => {
  const { refused } = await checkRevision(env, revision)
  if (refused !== undefined) throw new RevisionRefused(refused)
  const read = async () => {
    const worker = await env.DISPATCHER.get(
      scriptName(revision),
      {},
      {
        outbound: {
          run: {
            runId: crypto.randomUUID(),
            botId: revision.botId,
            workflowId: revision.workflowId,
            grants: NO_GRANTS,
            secrets: [],
            mode: 'probe',
          },
        },
        limits: { cpuMs: FILE_CPU_MS },
      },
    )
    return worker.fetch(
      new Request(`${ASSETS_ORIGIN}${path}${search}`, {
        method: request.method,
        headers: FILE_HEADERS.flatMap((name) => {
          const value = request.headers.get(name)
          return value === null ? [] : [[name, value] as [string, string]]
        }),
        // Followed here, a directory's redirect would serve its index.html at the wrong URL.
        redirect: 'manual',
      }),
    )
  }
  const response = await read().catch(async (error: unknown) => {
    if (!missingWorker(error)) throw error
    await deployFromStorage(env, storage, revision)
    return read()
  })
  const headers = new Headers(response.headers)
  headers.delete('set-cookie')
  headers.set('x-content-type-options', 'nosniff')
  const location = headers.get('location')
  if (location !== null) {
    const target = new URL(location, `${ASSETS_ORIGIN}${path}`)
    if (target.origin === ASSETS_ORIGIN) {
      const query = target.search === '' ? search : target.search
      headers.set(
        'location',
        `${relativeLocation(`${root}${path}`, `${root}${target.pathname}`)}${query}`,
      )
    }
  }
  return new Response(response.body, { status: response.status, headers })
}

/** Serve one request `caller` sent to the Activity host. */
export const serveActivity =
  (env: Env, ctx: ExecutionContext, caller: Caller) =>
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const activity = activityOf(url.pathname)
    if (activity === undefined) return refuseRoute(404, 'not_found')
    const { botId, name, path } = activity
    const storage = await storageOf(env)
    const revision = (await storage.enabledRevisions(botId)).find(
      (enabled) => enabled.name === name && enabled.activity,
    )
    if (revision === undefined) return refuseRoute(404, 'not_found')
    const root = `/${botId}/${name}`
    // The Activity's root is its directory: without the slash, its page's relative URLs would
    // resolve beside it, outside the Activity.
    if (url.pathname === root) {
      return new Response(null, {
        status: 308,
        headers: { location: `${relativeLocation(root, `${root}/`)}${url.search}` },
      })
    }
    if (path === ACTIVITY_TOKEN_PATH) return signIn(env, botId, request, caller)
    if (path.startsWith(ACTIVITY_API_PREFIX)) {
      // Checked with Discord before anything runs: no valid token, no run.
      const token = request.headers.get('authorization')?.match(BEARER)?.[1]
      const owner =
        token === undefined
          ? { invalid: true as const }
          : await botOf(env, botId).activityUser(botId, token, caller)
      if ('retryAfter' in owner) {
        return refuseRoute(503, 'try_again_later', { 'retry-after': String(owner.retryAfter) })
      }
      if ('invalid' in owner) {
        return refuseRoute(401, 'unauthorized', { 'www-authenticate': 'Bearer' })
      }
      return forwardRoute(request, activity, url.href, serveRoute(env, ctx), owner.userId)
    }
    if (!READS.has(request.method)) {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
    }
    return serveFile(env, storage, revision, request, { root, path, search: url.search }).catch(
      () => refuseRoute(502, 'activity_unavailable'),
    )
  }
