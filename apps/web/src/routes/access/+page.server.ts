import { redirect } from '@sveltejs/kit'
import type { PageServerLoad } from './$types'

/**
 * Whether the auth server let this person in, or turned them away: `?waitlist` after adding them to the community server's
 * waitlist, `?denied` otherwise. `?failed` means sign-in didn't finish. All come from signing in. `?removed` comes from the
 * dashboard, for someone whose access was taken away. Someone signed in goes on to the dashboard where there is one. Per
 * person, so never cached.
 */
export const load: PageServerLoad = ({ locals, url, setHeaders }) => {
  if (locals.session !== undefined && locals.env.DASHBOARD === 'on') redirect(303, '/dashboard')
  setHeaders({ 'cache-control': 'private, no-store' })
  return {
    signedIn: locals.session !== undefined,
    waitlist: url.searchParams.has('waitlist'),
    denied: url.searchParams.has('denied'),
    removed: url.searchParams.has('removed'),
    failed: url.searchParams.has('failed'),
  }
}
