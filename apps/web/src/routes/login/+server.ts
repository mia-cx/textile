import { redirect } from '@sveltejs/kit'
import {
  authorizeUrl,
  FAILED,
  FLOW_COOKIE,
  FLOW_SECONDS,
  type Flow,
  home,
  signInConfig,
  startFlow,
} from '#lib/server/auth.ts'
import { cookieOptions, seal } from '#lib/server/session.ts'
import type { RequestHandler } from './$types'

/**
 * Sends the person to the auth server to sign in, unless they already are. The flow waits in a short sealed cookie.
 * With `?servers`, someone signed in goes too: Discord then lets Textile list their servers, which a sign-in from before
 * it asked never did. Their session stays as it is until the new one replaces it.
 */
export const GET: RequestHandler = async ({ request, url, cookies, locals }) => {
  const servers = url.searchParams.has('servers')
  if (locals.session && !servers) redirect(303, home(locals.env))
  const { issuer, sessionKey } = signInConfig(locals.env)
  // An auth server that can't register the sign-in leaves nothing to send the person to. The log names the stage only:
  // never the URL, cookies, or the error, which may quote the request.
  const flow = await startFlow(locals.env, request, issuer, url.origin).catch(() => {
    // biome-ignore lint/suspicious/noConsole: Workers Logs is where an operator sees the auth server failing.
    console.error('Sign-in failed: the auth server did not register the client.')
  })
  if (flow === undefined) redirect(303, FAILED)
  const kept: Flow = { ...flow, servers }
  cookies.set(FLOW_COOKIE, await seal(sessionKey, FLOW_COOKIE, kept, FLOW_SECONDS), {
    ...cookieOptions,
    maxAge: FLOW_SECONDS,
  })
  redirect(303, await authorizeUrl(issuer, url.origin, flow), {
    external: [new URL(issuer).origin],
  })
}
