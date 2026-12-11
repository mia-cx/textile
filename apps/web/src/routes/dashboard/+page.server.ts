import { error, redirect } from '@sveltejs/kit'
import { dashboardBots } from '$lib/server/dashboard'
import { endSession } from '$lib/server/session'
import type { PageServerLoad } from './$types'

/** The bots the signed-in person manages. Signed out, or with a sign-in the auth server no longer accepts, they sign in. */
export const load: PageServerLoad = async ({ locals, cookies, setHeaders }) => {
  if (locals.env.DASHBOARD !== 'on') error(404, 'Not found')
  setHeaders({ 'cache-control': 'private, no-store' })
  if (locals.session === undefined) redirect(303, '/login')
  const bots = await dashboardBots(locals.env, locals.session)
  if (bots === undefined) {
    endSession(cookies)
    redirect(303, '/login')
  }
  return { bots }
}
