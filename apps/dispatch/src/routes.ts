/** Inbound workflow routes, `/workflows/<bot ID>/<name>`, which anyone may call. */
import {
  answer,
  ROUTE_DEADLINE_MS,
  ROUTE_REQUESTS_PER_BOT,
  ROUTE_TIMEOUT_MS,
  type RouteRequest,
  refuseRoute,
  type ServeRoute,
} from '@textile/isolate/cloud'
import { botOf, type Env, labelOf, log, recorder, recordOutcome, run, storageOf } from './run.ts'

/**
 * Serve one route request with the bot's enabled revision of workflow `name`, within the bot's
 * route slots, which its `Bot` object counts across every location.
 */
export const serveRoute =
  (env: Env, ctx: ExecutionContext): ServeRoute =>
  async (botId, name, request: RouteRequest, signal) => {
    const receivedAt = new Date()
    const storage = await storageOf(env)
    const revision = (await storage.enabledRevisions(botId)).find(
      (enabled) => enabled.name === name && enabled.route,
    )
    if (revision === undefined) return refuseRoute(404, 'not_found')
    const bot = botOf(env, botId)
    // The slot lasts no longer than the request may, even if its release never arrives.
    const lease = await bot.admit(ROUTE_REQUESTS_PER_BOT, ROUTE_DEADLINE_MS)
    if (lease === undefined) return refuseRoute(503, 'unavailable', { 'retry-after': '1' })
    try {
      const runId = crypto.randomUUID()
      const event = `HTTP ${request.method}`
      const record = recorder(ctx, storage, bot, revision, { runId, event, receivedAt })
      const user = await bot.user(botId).catch((cause: unknown) => {
        log(`${labelOf(revision)}: the bot's user could not be read: ${String(cause)}`)
        return undefined
      })
      if (user === undefined) return refuseRoute(503, 'unavailable', { 'retry-after': '1' })
      const outcome = await run(env, storage, revision, {
        runId,
        input: { user, request },
        timeoutMs: ROUTE_TIMEOUT_MS,
        signal,
      })
      if (outcome.outcome !== 'completed') {
        recordOutcome(record, outcome)
        return outcome.outcome === 'timed_out'
          ? refuseRoute(504, 'workflow_timed_out')
          : refuseRoute(502, 'workflow_failed')
      }
      const response = answer(outcome.result)
      if (response !== undefined) {
        record('completed', null, outcome.logs)
        return response
      }
      record('crashed', 'The fetch handler answered with a malformed response.', outcome.logs)
      return refuseRoute(502, 'workflow_failed')
    } finally {
      // Kept alive past the response, so a caller hanging up doesn't cancel it.
      ctx.waitUntil(bot.release(lease))
    }
  }

/** How long a caller past a limit is told to wait: the limits' period. */
const LIMIT_PERIOD_SECONDS = '10'

/**
 * `serveRoute` for the public, whose requests each read storage, which every bot's events share.
 * One caller past `ROUTES_PER_CALLER` gets 429, so it can't spend what `ROUTES_IN_TOTAL` leaves
 * for everyone else; past that, callers get 503.
 */
export const servePublicRoute =
  (env: Env, ctx: ExecutionContext, caller: string): ServeRoute =>
  async (...route) => {
    const retry = { 'retry-after': LIMIT_PERIOD_SECONDS }
    if (!(await env.ROUTES_PER_CALLER.limit({ key: caller })).success) {
      return refuseRoute(429, 'too_many_requests', retry)
    }
    if (!(await env.ROUTES_IN_TOTAL.limit({ key: 'routes' })).success) {
      return refuseRoute(503, 'unavailable', retry)
    }
    return serveRoute(env, ctx)(...route)
  }
