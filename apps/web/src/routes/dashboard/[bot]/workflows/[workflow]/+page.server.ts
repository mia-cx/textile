import { error, fail, redirect } from '@sveltejs/kit'
import { COMMANDS_LEFT } from '#lib/dashboard.ts'
import { signInConfig } from '#lib/server/auth.ts'
import {
  type BotAnswer,
  dashboardApi,
  dashboardChange,
  type RevisionAnswer,
  type ValuesAnswer,
  type WorkflowAnswer,
  workflowChange,
} from '#lib/server/dashboard.ts'
import type { Actions, PageServerLoad } from './$types'

/** The API path of the page's workflow. */
const workflowPath = (params: { bot: string; workflow: string }) =>
  `bots/${encodeURIComponent(params.bot)}/workflows/${encodeURIComponent(params.workflow)}`

/**
 * One workflow: its kept revisions, one revision's source (`?revision=<n>`, or by default the one running, else the
 * latest), its newest runs, its pending schedules, a page of its stored values (`?after=<key>` for the next), and its
 * route's public URL while it has one.
 */
export const load: PageServerLoad = async ({ locals, cookies, params, url }) => {
  const path = workflowPath(params)
  const after = url.searchParams.get('after')
  const [{ bot: owner, workflows }, { revisions, runs, schedules, viewer }, values] =
    await Promise.all([
      dashboardApi<BotAnswer>(locals, cookies, `bots/${encodeURIComponent(params.bot)}/workflows`),
      dashboardApi<WorkflowAnswer>(locals, cookies, path),
      dashboardApi<ValuesAnswer>(
        locals,
        cookies,
        `${path}/values${after === null ? '' : `?after=${encodeURIComponent(after)}`}`,
      ),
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
  // Central serves routes on the auth server's origin.
  const route = summary.enabled?.route
  const routeUrl = route == null ? null : `${signInConfig(locals.env).issuer}${route}`
  return {
    bot: owner,
    workflow: summary,
    revisions,
    revision,
    runs,
    schedules,
    values,
    after,
    routeUrl,
    viewer,
  }
}

const field = (form: FormData, name: string) => String(form.get(name) ?? '')

/** Where on the page a change was made, so its answer shows there. */
type Where = 'workflow' | 'values' | 'schedules'

/** A change's answer: what it did, or why it was refused, with what the person had typed kept. */
const answered = (refused: string | undefined, done: string, where: Where, kept: object = {}) =>
  refused === undefined ? { done, where } : fail(422, { refused, where, ...kept })

/** As `answered`, for a change to the workflow itself, with what it warns of. */
const changed = (answer: Awaited<ReturnType<typeof workflowChange>>, done: string) =>
  'refused' in answer
    ? fail(422, { refused: answer.refused, where: 'workflow' as const })
    : { done, warning: answer.warning, where: 'workflow' as const }

/**
 * What a manager does to the workflow. Enabling runs the form's `revision`, which rolls back when it's older than the
 * one running; a refusal, such as an upload that failed, keeps the page with the reason. Deleting leaves for the bot.
 */
export const actions: Actions = {
  enable: async ({ locals, cookies, params, request }) => {
    const revision = Number((await request.formData()).get('revision'))
    if (!Number.isSafeInteger(revision) || revision < 1)
      return fail(400, { refused: 'Pick a revision to run.', where: 'workflow' })
    const answer = await workflowChange(locals, cookies, `${workflowPath(params)}/enable`, {
      revision,
    })
    return changed(answer, `Revision ${revision} is running.`)
  },
  disable: async ({ locals, cookies, params }) => {
    const answer = await workflowChange(locals, cookies, `${workflowPath(params)}/disable`)
    return changed(answer, 'Disabled. Its revisions stay.')
  },
  delete: async ({ locals, cookies, params }) => {
    const answer = await workflowChange(locals, cookies, `${workflowPath(params)}/delete`)
    if ('refused' in answer) return fail(422, { refused: answer.refused, where: 'workflow' })
    // The bot's page warns in its own words, so nobody can put theirs in a link to it.
    const left = answer.warning === undefined ? '' : `?${COMMANDS_LEFT}`
    redirect(303, `/dashboard/${encodeURIComponent(params.bot)}${left}`)
  },
  setValue: async ({ locals, cookies, params, request }) => {
    const form = await request.formData()
    const key = field(form, 'key')
    const value = field(form, 'value')
    const refused = await dashboardChange(locals, cookies, `${workflowPath(params)}/values/set`, {
      key,
      value,
    })
    return answered(refused, `${key} is stored.`, 'values', { key, value })
  },
  deleteValue: async ({ locals, cookies, params, request }) => {
    const key = field(await request.formData(), 'key')
    const refused = await dashboardChange(
      locals,
      cookies,
      `${workflowPath(params)}/values/delete`,
      {
        key,
      },
    )
    return answered(refused, `${key} is deleted.`, 'values')
  },
  cancelSchedule: async ({ locals, cookies, params, request }) => {
    const id = field(await request.formData(), 'id')
    const refused = await dashboardChange(
      locals,
      cookies,
      `${workflowPath(params)}/schedules/cancel`,
      { id },
    )
    return answered(refused, 'Cancelled. It won’t run.', 'schedules')
  },
}
