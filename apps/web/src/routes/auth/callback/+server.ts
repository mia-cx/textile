import { redirect } from '@sveltejs/kit'
import { FAILED, FLOW_COOKIE, type Flow, redeem, signInConfig } from '$lib/server/auth'
import { cookieOptions, unseal, writeSession } from '$lib/server/session'
import type { RequestHandler } from './$types'

/**
 * The auth server sends the person back here. A matching state proves this browser started the sign-in, and `iss`
 * that the auth server answered. `access_denied` means its allowlist doesn't name them, or they cancelled; either way
 * nobody is signed in, so they can try again. With `waitlist=joined` beside it, the auth server also added them to
 * the community server's waitlist. Any other error, or a code that won't redeem, means sign-in didn't finish.
 */
export const GET: RequestHandler = async ({ url, cookies, locals }) => {
  const { issuer, sessionKey } = signInConfig(locals.env)
  const flow = await unseal<Flow>(sessionKey, FLOW_COOKIE, cookies.get(FLOW_COOKIE))
  const params = url.searchParams
  // A stale or forged callback: back to where signing in starts, leaving a newer sign-in's cookie for its own callback.
  if (!flow || params.get('state') !== flow.state || params.get('iss') !== issuer)
    redirect(303, '/access')
  cookies.delete(FLOW_COOKIE, { ...cookieOptions(url), path: '/auth' })
  const error = params.get('error')
  if (error === 'access_denied')
    redirect(303, params.get('waitlist') === 'joined' ? '/access?waitlist' : '/access?denied')
  // Discord or the auth server failed after the person authorized: nobody turned them away, so they try again.
  if (error !== null) redirect(303, FAILED)
  const code = params.get('code')
  if (!code) redirect(303, '/access')
  // As at /login, the log names the stage only.
  const redeemed = await redeem(locals.env, issuer, url.origin, flow, code).catch(() => {
    // biome-ignore lint/suspicious/noConsole: Workers Logs is where an operator sees the auth server failing.
    console.error('Sign-in failed: the auth server did not redeem the code.')
  })
  if (redeemed === undefined) redirect(303, FAILED)
  await writeSession(cookies, url, sessionKey, { token: redeemed.token }, redeemed.seconds)
  redirect(303, '/access')
}
