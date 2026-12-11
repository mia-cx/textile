import { error, fail, redirect } from '@sveltejs/kit'
import {
  type BotAnswer,
  dashboardApi,
  dashboardChange,
  type RevisionAnswer,
  type WorkflowAnswer,
} from '$lib/server/dashboard'
import type { Actions, PageServerLoad } from './$types'

/** The API path of the page's workflow. */
const workflowPath = (params: { bot: string; workflow: string }) =>
  `bots/${encodeURIComponent(params.bot)}/workflows/${encodeURIComponent(params.workflow)}`

/**
 * One workflow: its kept revisions, one revision's source (`?revision=<n>`, or by default the one running, else the
 * latest), and its newest runs.
 */
export const load: PageServerLoad = async ({ locals, cookies, params, url, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  const path = workflowPath(params)
  const [{ bot: owner, workflows }, { revisions, runs, viewer }] = await Promise.all([
    dashboardApi<BotAnswer>(locals, cookies, `bots/${encodeURIComponent(params.bot)}/workflows`),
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

/**
 * What a manager does to the workflow. Enabling runs the form's `revision`, which rolls back when it's older than the
 * one running; a refusal, such as an upload that failed, keeps the page with the reason. Deleting leaves for the bot.
 */
export const actions: Actions = {
  enable: async ({ locals, cookies, params, request }) => {
    const revision = Number((await request.formData()).get('revision'))
    if (!Number.isSafeInteger(revision) || revision < 1)
      return fail(400, { refused: 'Pick a revision to run.' })
    const refused = await dashboardChange(locals, cookies, `${workflowPath(params)}/enable`, {
      revision,
    })
    return refused === undefined
      ? { done: `Revision ${revision} is running.` }
      : fail(422, { refused })
  },
  disable: async ({ locals, cookies, params }) => {
    const refused = await dashboardChange(locals, cookies, `${workflowPath(params)}/disable`)
    return refused === undefined
      ? { done: 'Disabled. Its revisions stay.' }
      : fail(422, { refused })
  },
  delete: async ({ locals, cookies, params }) => {
    const refused = await dashboardChange(locals, cookies, `${workflowPath(params)}/delete`)
    if (refused !== undefined) return fail(422, { refused })
    redirect(303, `/dashboard/${encodeURIComponent(params.bot)}`)
  },
}
