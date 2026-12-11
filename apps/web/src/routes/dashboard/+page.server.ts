import { type BotsAnswer, dashboardApi } from '$lib/server/dashboard'
import type { PageServerLoad } from './$types'

/** The bots the signed-in person manages. */
export const load: PageServerLoad = async ({ locals, cookies, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  return dashboardApi<BotsAnswer>(locals, cookies, 'bots')
}
