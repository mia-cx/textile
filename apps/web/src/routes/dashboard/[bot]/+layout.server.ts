import { type BotAnswer, dashboardApi } from '#lib/server/dashboard.ts'
import type { LayoutServerLoad } from './$types'

/**
 * One bot the signed-in person manages, for every tab of its console: who it is, its workflows and their recent
 * changes, its newest runs, its secrets by name, and who is looking.
 */
export const load: LayoutServerLoad = async ({ locals, cookies, params, url }) => {
  // Read so that this loads again on every tab, whose runs and changes are then current.
  void url.pathname
  const { bot, workflows, runs, secrets, viewer } = await dashboardApi<BotAnswer>(
    locals,
    cookies,
    `bots/${encodeURIComponent(params.bot)}/workflows`,
  )
  // Staging can deploy the site ahead of central, which until then answers without runs.
  return {
    bot,
    workflows: workflows.workflows,
    changes: workflows.changes,
    runs: runs ?? [],
    secrets,
    viewer,
  }
}
