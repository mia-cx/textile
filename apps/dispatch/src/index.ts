/**
 * The dispatch Worker: it runs workflow revisions as user Workers in the dispatch namespace and
 * records their runs. It serves inbound workflow routes, `/workflows/<bot ID>/<name>`; takes the
 * Gateway events bot hosts post to `/runs`; and fires schedule ticks from its cron trigger. See
 * apps/docs/research/workers-for-platforms.md.
 */
import {
  DEPLOY_PATH,
  type DispatchedRevision,
  type DispatchedRun,
  handleRoute,
  RUNS_PATH,
} from '@textile/isolate/cloud'
import { deployed, dispatched, fireSchedules, fromBotHost } from './events.ts'
import { serveRoute } from './routes.ts'
import type { Env } from './run.ts'

export type { Env } from './run.ts'

/** What bot hosts may ask for, by path; everything else is an inbound workflow route. */
const FROM_BOT_HOSTS = new Set([RUNS_PATH, DEPLOY_PATH])

export default {
  fetch: async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    const { pathname } = new URL(request.url)
    if (!FROM_BOT_HOSTS.has(pathname)) {
      return handleRoute(request, new URL(request.url).origin, serveRoute(env, ctx))
    }
    if (!fromBotHost(request, env)) return new Response('Unauthorized', { status: 401 })
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    return pathname === RUNS_PATH
      ? dispatched(env, ctx, (await request.json()) as DispatchedRun)
      : deployed(env, (await request.json()) as DispatchedRevision)
  },
  scheduled: (_controller: unknown, env: Env, ctx: ExecutionContext): void =>
    ctx.waitUntil(fireSchedules(env, ctx)),
}
