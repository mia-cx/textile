/**
 * The dispatch Worker: it runs workflow revisions as user Workers in the dispatch namespace and
 * records their runs. It serves inbound workflow routes, `/workflows/<bot ID>/<name>`; takes the
 * Gateway events bot hosts post to `/runs`; runs agents' SQL against bots' databases at
 * `/database`; and fires schedule ticks from its cron trigger. See
 * apps/docs/research/workers-for-platforms.md.
 */
import {
  DATABASE_PATH,
  type DatabaseQuery,
  DEPLOY_PATH,
  type DispatchedRevision,
  type DispatchedRun,
  handleRoute,
  RUNS_PATH,
} from '@textile/isolate/cloud'
import { answerQuery, query } from './database.ts'
import { deployed, dispatched, fireSchedules, fromBotHost } from './events.ts'
import { serveRoute } from './routes.ts'
import { botOf, type Env, storageOf } from './run.ts'

export type { Env } from './run.ts'

/** What bot hosts may ask for, by path; everything else is an inbound workflow route. */
const FROM_BOT_HOSTS = new Set([RUNS_PATH, DEPLOY_PATH, DATABASE_PATH])

/** Run SQL a bot host posted for an agent, against that bot's database only. */
const queried = async (env: Env, posted: DatabaseQuery) =>
  answerQuery(query(env, await storageOf(env), botOf(env, posted.botId), posted))

export default {
  fetch: async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    const { pathname } = new URL(request.url)
    if (!FROM_BOT_HOSTS.has(pathname)) {
      return handleRoute(request, new URL(request.url).origin, serveRoute(env, ctx))
    }
    if (!fromBotHost(request, env)) return new Response('Unauthorized', { status: 401 })
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const body: unknown = await request.json()
    if (pathname === RUNS_PATH) return dispatched(env, ctx, body as DispatchedRun)
    if (pathname === DEPLOY_PATH) return deployed(env, body as DispatchedRevision)
    return queried(env, body as DatabaseQuery)
  },
  scheduled: (_controller: unknown, env: Env, ctx: ExecutionContext): void =>
    ctx.waitUntil(fireSchedules(env, ctx)),
}
