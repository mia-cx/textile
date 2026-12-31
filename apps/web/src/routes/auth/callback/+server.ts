import { redirect } from '@sveltejs/kit'
import {
  FLOW_COOKIE,
  type Flow,
  failed,
  home,
  invitePath,
  redeem,
  signInConfig,
} from '#lib/server/auth.ts'
import { cookieOptions, unseal, writeSession } from '#lib/server/session.ts'
import type { RequestHandler } from './$types'

const SERVERS = '/servers'

/**
 * The auth server sends the person back here. A matching state proves this browser started the sign-in, and `iss`
 * that the auth server answered. `access_denied` means they don't have access, or they cancelled; either way nobody is
 * signed in, so they can try again, at the invite they came by if there was one. With `waitlist=joined` beside it, the
 * auth server also added them to the community server's waitlist. Any other error, or a code that won't redeem, means
 * sign-in didn't finish. Someone already signed in who came from the servers' page goes back there either way, still
 * signed in.
 */
export const GET: RequestHandler = async ({ request, url, cookies, locals }) => {
  const { issuer, sessionKey } = signInConfig(locals.env)
  const flow = await unseal<Flow>(sessionKey, FLOW_COOKIE, cookies.get(FLOW_COOKIE))
  const params = url.searchParams
  // A stale or forged callback: back to where signing in starts, leaving a newer sign-in's cookie for its own callback.
  if (!flow || params.get('state') !== flow.state || params.get('iss') !== issuer)
    redirect(303, '/access')
  cookies.delete(FLOW_COOKIE, cookieOptions)
  const { invite } = flow
  /** Where a sign-in that let nobody in ends: `page`, or the servers' page for someone who still is. */
  const without = (page: string) =>
    redirect(303, flow.servers === true && locals.session !== undefined ? SERVERS : page)
  const error = params.get('error')
  if (error === 'access_denied') {
    if (params.get('waitlist') === 'joined') without('/access?waitlist')
    without(invite === undefined ? '/access?denied' : invitePath(invite))
  }
  // Discord or the auth server failed after the person authorized: nobody turned them away, so they try again.
  if (error !== null) without(failed(invite))
  const code = params.get('code')
  if (!code) return without('/access')
  // As at /login, the log names the stage only.
  const redeemed = await redeem(locals.env, request, issuer, url.origin, flow, code).catch(() => {
    // biome-ignore lint/suspicious/noConsole: Workers Logs is where an operator sees the auth server failing.
    console.error('Sign-in failed: the auth server did not redeem the code.')
  })
  if (redeemed === undefined) return without(failed(invite))
  // The invite ran out while they signed in, or can't let this person in: its page says which.
  if (redeemed === 'refused')
    return without(invite === undefined ? '/access?denied' : `${invitePath(invite)}?refused`)
  await writeSession(cookies, sessionKey, { token: redeemed.token }, redeemed.seconds)
  redirect(303, flow.servers === true ? SERVERS : home(locals.env))
}
