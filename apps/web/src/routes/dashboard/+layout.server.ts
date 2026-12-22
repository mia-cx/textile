import { type BotsAnswer, dashboardApi } from '#lib/server/dashboard.ts'
import type { LayoutServerLoad } from './$types'

/** The bots the signed-in person manages, which the console's bar switches between and its first page lists. */
export const load: LayoutServerLoad = async ({ locals, cookies, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  return dashboardApi<BotsAnswer>(locals, cookies, 'bots')
}
