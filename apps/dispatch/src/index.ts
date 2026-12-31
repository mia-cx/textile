/**
 * The dispatch Worker: it runs workflow revisions as user Workers in the dispatch namespace and
 * records their runs. It serves inbound workflow routes, `/workflows/<bot ID>/<name>`; takes the
 * Gateway events bot hosts post to `/runs`, their scripts and publish probes at `/scripts`, the
 * revisions they enable at `/deploy` and retire at `/retire`, agents' SQL against bots' databases
 * at `/database`, and route requests that reached them at `/routes`; fires schedule ticks from its
 * cron trigger; and serves Discord Activities on `ACTIVITY_HOST`. See
 * apps/docs/research/workers-for-platforms.md and apps/docs/research/discord-activities.md.
 */
import {
  DATABASE_PATH,
  type DatabaseQuery,
  DEPLOY_PATH,
  type DeployedRevision,
  type DispatchedRoute,
  type DispatchedRun,
  type DispatchedScript,
  handleRoute,
  RETIRE_PATH,
  type RetiredWorkers,
  ROUTES_PATH,
  RUNS_PATH,
  SCRIPTS_PATH,
} from '@textile/isolate/cloud'
import { serveActivity } from './activities.ts'
import { answerQuery, query } from './database.ts'
import { sweepRetired } from './deploy.ts'
import {
  deployed,
  dispatched,
  fireSchedules,
  fromBotHost,
  retired,
  rollOutRuntime,
  sweepUserWorkers,
} from './events.ts'
import { routed, serveRoute } from './routes.ts'
import { botOf, type Env, log, storageOf } from './run.ts'
import { scripted, sweepScripts } from './scripts.ts'
import { throttled } from './throttle.ts'

export type { Env } from './run.ts'

/** What bot hosts may post, by path; everything else is an inbound workflow route. */
const FROM_BOT_HOSTS: Record<
  string,
  (env: Env, ctx: ExecutionContext, body: never) => Promise<Response>
> = {
  [RUNS_PATH]: (env, ctx, run: DispatchedRun) => dispatched(env, ctx, run),
  [DEPLOY_PATH]: (env, _ctx, revision: DeployedRevision) => deployed(env, revision),
  [RETIRE_PATH]: (env, _ctx, workers: RetiredWorkers) => retired(env, workers),
  [SCRIPTS_PATH]: (env, ctx, script: DispatchedScript) => scripted(env, ctx, script),
  [ROUTES_PATH]: (env, ctx, route: DispatchedRoute) => routed(env, ctx, route),
  // Agents' SQL, against the posting bot's own database only.
  [DATABASE_PATH]: async (env, _ctx, posted: DatabaseQuery) =>
    answerQuery(query(env, await storageOf(env), botOf(env, posted.botId), posted)),
}

export default {
  fetch: async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    const { hostname, pathname } = new URL(request.url)
    // Its own hostname serves Activities and nothing else.
    if (hostname === env.ACTIVITY_HOST) return serveActivity(env, ctx)(request)
    const handle = FROM_BOT_HOSTS[pathname]
    if (handle === undefined) {
      // Cloudflare sets the header on every request from the internet, over any the caller sent.
      const caller = request.headers.get('cf-connecting-ip') ?? ''
      const serve = throttled(env, caller, serveRoute(env, ctx))
      return handleRoute(request, new URL(request.url).origin, serve)
    }
    if (!fromBotHost(request, env)) return new Response('Unauthorized', { status: 401 })
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    return handle(env, ctx, (await request.json()) as never)
  },
  scheduled: ({ scheduledTime }: ScheduledController, env: Env, ctx: ExecutionContext): void =>
    ctx.waitUntil(
      Promise.all([
        fireSchedules(env, ctx),
        rollOutRuntime(env).catch((error: unknown) =>
          log(`Rolling out the runtime failed: ${String(error)}`),
        ),
        // Replaced revisions' user Workers, once their runs in flight had time to finish.
        sweepRetired(env, scheduledTime).catch((error: unknown) =>
          log(`Deleting replaced user Workers failed; the hourly sweep will: ${String(error)}`),
        ),
        // Once an hour, delete the user Workers nothing runs anymore, and the agents whose sign-in
        // lapsed: where this Worker runs workflows, bot hosts delete those only as they start.
        ...(new Date(scheduledTime).getUTCMinutes() === 0
          ? [
              sweepScripts(env, scheduledTime),
              sweepUserWorkers(env, scheduledTime).catch((error: unknown) =>
                log(`Sweeping user Workers failed: ${String(error)}`),
              ),
              storageOf(env)
                .then((storage) => storage.pruneClientGrants())
                .catch((error: unknown) => log(`Pruning client grants failed: ${String(error)}`)),
            ]
          : []),
      ]),
    ),
}
