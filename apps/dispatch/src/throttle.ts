/** What keeps a flood of requests from the public from slowing every bot down. */
import { refuseRoute, type ServeRoute } from '@textile/isolate/cloud'
import type { Caller, Env } from './run.ts'

/** How long a caller past a limit is told to wait: the limits' period, in seconds. */
const RETRY = { 'retry-after': '10' }

/**
 * The address Cloudflare gives every Worker that calls from another zone, whoever wrote it.
 * Discord's proxy, which every Activity's requests come through, is one.
 */
const WORKERS_ADDRESS = '2a06:98c0:3600::103'
/** The first four of an IPv6 address's eight groups name a network, which one connection gets whole. */
const NETWORK_GROUPS = 4
const GROUPS = 8

/** An IPv4 address as it is, and an IPv6 address's /64 network. */
const networkOf = (address: string) => {
  if (!address.includes(':')) return address
  const [before = '', after] = address.split('::')
  const groupsOf = (part: string) => (part === '' ? [] : part.split(':'))
  const head = groupsOf(before)
  const tail = groupsOf(after ?? '')
  const zeros = Array.from({ length: Math.max(0, GROUPS - head.length - tail.length) }, () => '0')
  const network = [...head, ...zeros, ...tail].slice(0, NETWORK_GROUPS)
  return `${network.map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`
}

/**
 * Who sent `request`, to count its requests by. Cloudflare sets both headers over any the caller
 * sent: `cf-connecting-ip` always, and `cf-worker`, the zone it runs in, on a Worker's.
 */
export const callerOf = (request: Request): Caller => {
  const address = request.headers.get('cf-connecting-ip') ?? ''
  return address === WORKERS_ADDRESS
    ? { key: `worker:${request.headers.get('cf-worker') ?? ''}`, worker: true }
    : { key: networkOf(address), worker: false }
}

/** Refuses `caller` past its own limit with 429, and anyone past the limit all share with 503. */
const overLimit = async (caller: Caller, own: RateLimit, shared: RateLimit) => {
  if (!(await own.limit({ key: caller.key })).success) {
    return refuseRoute(429, 'too_many_requests', RETRY)
  }
  if (!(await shared.limit({ key: 'all' })).success) return refuseRoute(503, 'unavailable', RETRY)
  return undefined
}

/**
 * `serve` for the public, whose requests each read storage, which every bot's events share. One
 * caller past `ROUTES_PER_CALLER` can't spend what `ROUTES_IN_TOTAL` leaves for everyone else.
 */
export const throttled =
  (env: Env, caller: Caller, serve: ServeRoute): ServeRoute =>
  async (...route) =>
    (await overLimit(caller, env.ROUTES_PER_CALLER, env.ROUTES_IN_TOTAL)) ?? serve(...route)

/**
 * Why the Activity host refuses `caller`'s request now, if it does. Everyone who opens an Activity
 * in Discord arrives as one caller, Discord's proxy, so a Worker's limit is far higher.
 */
export const overActivityLimit = (env: Env, caller: Caller) =>
  overLimit(
    caller,
    caller.worker ? env.ACTIVITIES_PER_WORKER : env.ROUTES_PER_CALLER,
    env.ACTIVITIES_IN_TOTAL,
  )
