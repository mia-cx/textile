import { fail } from '@sveltejs/kit'
import { dashboardApi, dashboardChange, type RepositoriesAnswer } from '#lib/server/dashboard.ts'
import type { Actions, PageServerLoad } from './$types'

/** The API path of the bot's trusted repositories. */
const repositoriesPath = (params: { bot: string }) =>
  `bots/${encodeURIComponent(params.bot)}/repositories`

/** The GitHub repositories the bot trusts to deploy. */
export const load: PageServerLoad = async ({ locals, cookies, params }) =>
  dashboardApi<RepositoriesAnswer>(locals, cookies, repositoriesPath(params))

const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim()
/** The names typed into `name`, separated by spaces, commas, or lines. */
const names = (form: FormData, name: string) => [
  ...new Set(
    field(form, name)
      .split(/[\s,]+/)
      .filter(Boolean),
  ),
]

/** Trust a repository, or stop. A refusal keeps what the person typed. */
export const actions: Actions = {
  trust: async ({ locals, cookies, params, request }) => {
    const form = await request.formData()
    const typed = {
      repository: field(form, 'repository'),
      branch: field(form, 'branch'),
      workflow: field(form, 'workflow'),
      families: field(form, 'families'),
      operations: field(form, 'operations'),
      hosts: field(form, 'hosts'),
      agents: field(form, 'agents'),
      secrets: field(form, 'secrets'),
      database: form.get('database') !== null,
      public: form.get('public') !== null,
    }
    const refused = await dashboardChange(locals, cookies, `${repositoriesPath(params)}/trust`, {
      repository: typed.repository,
      branch: typed.branch,
      workflow: typed.workflow,
      limit: {
        grants: {
          families: names(form, 'families'),
          operations: names(form, 'operations'),
          hosts: names(form, 'hosts'),
          agents: names(form, 'agents'),
        },
        secrets: names(form, 'secrets'),
        database: typed.database,
        public: typed.public,
      },
    })
    return refused === undefined
      ? { done: `${typed.repository} can deploy.` }
      : fail(422, { refused, typed })
  },
  remove: async ({ locals, cookies, params, request }) => {
    const form = await request.formData()
    const refused = await dashboardChange(
      locals,
      cookies,
      `${repositoriesPath(params)}/${encodeURIComponent(field(form, 'id'))}/remove`,
    )
    return refused === undefined
      ? {
          done: `${field(form, 'repository')} can no longer deploy. What it deployed keeps running.`,
        }
      : fail(422, { refused })
  },
}
