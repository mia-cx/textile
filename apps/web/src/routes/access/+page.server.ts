import type { PageServerLoad } from './$types'

/**
 * Whether the auth server let this person in, or turned them away: `?waitlist` after adding them to the community server's
 * waitlist, `?denied` otherwise. `?failed` means sign-in didn't finish. All come from signing in. Per person, so never
 * cached.
 */
export const load: PageServerLoad = ({ locals, url, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  return {
    signedIn: locals.session !== undefined,
    dashboard: locals.env.DASHBOARD === 'on',
    waitlist: url.searchParams.has('waitlist'),
    denied: url.searchParams.has('denied'),
    failed: url.searchParams.has('failed'),
  }
}
