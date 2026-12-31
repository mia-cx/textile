import { redirect } from '@sveltejs/kit'
import { home, inviteState, signInConfig } from '#lib/server/auth.ts'
import type { PageServerLoad } from './$types'

/**
 * An invite link: whether it still lets someone in, never whose it is. Opening it spends nothing; signing in from here
 * does. Someone signed in goes on to where they belong. `?failed` means that sign-in didn't finish, and `?refused` that
 * the invite didn't let the person in. Without a referrer, since the address is the invite and other Workers log it.
 */
export const load: PageServerLoad = async ({ params, url, request, locals, setHeaders }) => {
  if (locals.session !== undefined) redirect(303, home(locals.env))
  setHeaders({ 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' })
  const { issuer } = signInConfig(locals.env)
  const state = await inviteState(locals.env, request, issuer, params.code)
  return {
    state: state === 'open' && url.searchParams.has('refused') ? 'refused' : state,
    failed: url.searchParams.has('failed'),
    /** Where signing in from this page goes, the header's link included: with the invite while it's any use. */
    login: state === 'open' ? `/login?invite=${encodeURIComponent(params.code)}` : '/login',
  } as const
}
