import { dashboardApi, type UsageAnswer } from '#lib/server/dashboard.ts'
import type { PageServerLoad } from './$types'

/** How much Textile is used. Anyone but its owner gets the 404 of a page that isn't there. */
export const load: PageServerLoad = async ({ locals, cookies }) => ({
  ...(await dashboardApi<UsageAnswer>(locals, cookies, 'usage')),
  at: new Date().toISOString(),
})
