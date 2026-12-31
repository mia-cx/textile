import { redirect } from '@sveltejs/kit'
import type { LayoutServerLoad } from './$types'

/** Someone signed out comes back here once they sign in. Per person, so never cached. */
export const load: LayoutServerLoad = ({ locals, setHeaders }) => {
  if (locals.session === undefined && locals.env.DASHBOARD === 'on') redirect(303, '/login?servers')
  setHeaders({ 'cache-control': 'private, no-store' })
}
