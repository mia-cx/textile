import { error } from '@sveltejs/kit'
import { authFetch, signInConfig } from '$lib/server/auth'
import type { Session } from '$lib/server/session'

/** A bot the signed-in person manages, as the auth server's dashboard API lists it. */
export interface DashboardBot {
  readonly id: string
  /** Its Discord username, or null while Discord can't be asked. */
  readonly name: string | null
  readonly avatarUrl: string
  /** Textile is running its shards, which may still be connecting: not what Discord sees connected. */
  readonly running: boolean
  /** Discord refused its stored token. */
  readonly refused: boolean
}

const UNAVAILABLE = "Your bots couldn't be loaded. Try again in a minute."

/**
 * The bots the person manages, from the auth server's dashboard API, with the token they signed in with. Undefined
 * when the auth server no longer accepts that token, so they sign in again.
 */
export async function dashboardBots(env: Env, session: Session) {
  const { issuer } = signInConfig(env)
  const response = await authFetch(env, `${issuer}/api/dashboard/bots`, {
    headers: { authorization: `Bearer ${session.token}` },
  }).catch(() => error(502, UNAVAILABLE))
  if (response.status === 401) return undefined
  if (!response.ok) error(502, UNAVAILABLE)
  const { bots } = (await response.json()) as { bots: ReadonlyArray<DashboardBot> }
  return bots
}
