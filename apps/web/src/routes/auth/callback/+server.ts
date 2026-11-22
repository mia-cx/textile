import { redirect } from '@sveltejs/kit'
import { FLOW_COOKIE, type Flow, redeem, signInConfig } from '$lib/server/auth'
import { cookieOptions, unseal, writeSession } from '$lib/server/session'
import type { RequestHandler } from './$types'

/**
 * The auth server sends the person back here. A matching state proves this browser started the sign-in, and `iss`
 * that the auth server answered. `access_denied` means its allowlist doesn't name them, or they cancelled; either way
 * nobody is signed in, so they can try again. With `waitlist=joined` beside it, the auth server also added them to
 * the community server's waitlist.
 */
export const GET: RequestHandler = async ({ url, cookies, locals }) => {
  const { issuer, sessionKey } = signInConfig(locals.env)
  const flow = await unseal<Flow>(sessionKey, FLOW_COOKIE, cookies.get(FLOW_COOKIE))
  const params = url.searchParams
  // A stale or forged callback: back to where signing in starts, leaving a newer sign-in's cookie for its own callback.
  if (!flow || params.get('state') !== flow.state || params.get('iss') !== issuer)
    redirect(303, '/access')
  cookies.delete(FLOW_COOKIE, { ...cookieOptions(url), path: '/auth' })
  if (params.get('error') === 'access_denied')
    redirect(303, params.get('waitlist') === 'joined' ? '/access?waitlist' : '/access?denied')
  const code = params.get('code')
  if (!code) redirect(303, '/access')
  const { token, seconds } = await redeem(locals.env, issuer, url.origin, flow, code)
  await writeSession(cookies, url, sessionKey, { token }, seconds)
  redirect(303, '/access')
}
