import { error } from '@sveltejs/kit'
import {
  type BotAnswer,
  dashboardApi,
  type RevisionAnswer,
  type WorkflowAnswer,
} from '$lib/server/dashboard'
import type { PageServerLoad } from './$types'

/**
 * One workflow: its kept revisions, one revision's source (`?revision=<n>`, or by default the one running, else the
 * latest), and its newest runs.
 */
export const load: PageServerLoad = async ({ locals, cookies, params, url, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  const bot = `bots/${encodeURIComponent(params.bot)}`
  const path = `${bot}/workflows/${encodeURIComponent(params.workflow)}`
  const [{ bot: owner, workflows }, { revisions, runs, viewer }] = await Promise.all([
    dashboardApi<BotAnswer>(locals, cookies, `${bot}/workflows`),
    dashboardApi<WorkflowAnswer>(locals, cookies, path),
  ])
  const summary = workflows.workflows.find(({ name }) => name === params.workflow)
  if (summary === undefined) error(404, 'Not found')
  const asked = url.searchParams.get('revision')
  const shown = asked ?? String(summary.enabled?.revision ?? summary.latestRevision)
  const { revision } = await dashboardApi<RevisionAnswer>(
    locals,
    cookies,
    `${path}/revisions/${encodeURIComponent(shown)}`,
  )
  return { bot: owner, workflow: summary, revisions, revision, runs, viewer }
}
