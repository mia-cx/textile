import { type BotAnswer, dashboardApi } from '$lib/server/dashboard'
import type { PageServerLoad } from './$types'

/** One bot the signed-in person manages, and its workflows. */
export const load: PageServerLoad = async ({ locals, cookies, params, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  const { bot, workflows } = await dashboardApi<BotAnswer>(
    locals,
    cookies,
    `bots/${encodeURIComponent(params.bot)}/workflows`,
  )
  return { bot, workflows: workflows.workflows }
}
