/** Inbound workflow routes, `/workflows/<bot ID>/<name>`, which anyone may call. */
import {
  answer,
  type DispatchedRoute,
  ROUTE_ANSWER_HEADER,
  ROUTE_DEADLINE_MS,
  ROUTE_REQUESTS_PER_BOT,
  ROUTE_TIMEOUT_MS,
  type RouteRequest,
  refuseRoute,
  type ServeRoute,
} from '@textile/isolate/cloud'
import { botOf, type Env, labelOf, log, recorder, recordOutcome, run, storageOf } from './run.ts'
import { checkRevision } from './terms.ts'

/**
 * Serve one route request with the bot's enabled revision of workflow `name`, within the bot's
 * route slots, which its `Bot` object counts across every location.
 */
export const serveRoute =
  (env: Env, ctx: ExecutionContext): ServeRoute =>
  async (botId, name, request: RouteRequest, signal) => {
    const receivedAt = new Date()
    const storage = await storageOf(env)
    const stored = (await storage.enabledRevisions(botId)).find(
      (enabled) => enabled.name === name && enabled.route,
    )
    if (stored === undefined) return refuseRoute(404, 'not_found')
    const bot = botOf(env, botId)
    // The slot lasts no longer than the request may, even if its release never arrives.
    const lease = await bot.admit(ROUTE_REQUESTS_PER_BOT, ROUTE_DEADLINE_MS)
    if (lease === undefined) return refuseRoute(503, 'unavailable', { 'retry-after': '1' })
    try {
      const revision = await checkRevision(env, stored)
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
        recordOutcome(record, outcome)
        return response
      }
      const malformed = 'The fetch handler answered with a malformed response.'
      record('crashed', malformed, outcome.logs, outcome.local)
      return refuseRoute(502, 'workflow_failed')
    } finally {
      // Kept alive past the response, so a caller hanging up doesn't cancel it.
      ctx.waitUntil(bot.release(lease))
    }
  }

/**
 * Serve a route request a bot host posted, as when its relay's own `/workflows/` path gets the
 * caller, and mark the answer as the route's own.
 */
export const routed = async (
  env: Env,
  ctx: ExecutionContext,
  { botId, name, request }: DispatchedRoute,
): Promise<Response> => {
  const signal = AbortSignal.timeout(ROUTE_DEADLINE_MS)
  const response = await serveRoute(env, ctx)(botId, name, request, signal)
  response.headers.set(ROUTE_ANSWER_HEADER, '1')
  return response
}
