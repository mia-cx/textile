/** What keeps a flood of inbound route requests from slowing every bot down. */
import { refuseRoute, type ServeRoute } from '@textile/isolate/cloud'
import type { Env } from './run.ts'

/** How long a caller past a limit is told to wait: the limits' period, in seconds. */
const RETRY = { 'retry-after': '10' }

/**
 * `serve` for the public, whose requests each read storage, which every bot's events share. One
 * caller past `ROUTES_PER_CALLER` gets 429, so it can't spend what `ROUTES_IN_TOTAL` leaves for
 * everyone else; past that, callers get 503.
 */
export const throttled =
  (env: Env, caller: string, serve: ServeRoute): ServeRoute =>
  async (...route) => {
    if (!(await env.ROUTES_PER_CALLER.limit({ key: caller })).success) {
      return refuseRoute(429, 'too_many_requests', RETRY)
    }
    if (!(await env.ROUTES_IN_TOTAL.limit({ key: 'routes' })).success) {
      return refuseRoute(503, 'unavailable', RETRY)
    }
    return serve(...route)
  }
