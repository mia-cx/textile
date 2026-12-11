import { fail } from '@sveltejs/kit'
import { type BotAnswer, dashboardApi, dashboardChange } from '$lib/server/dashboard'
import type { Actions, PageServerLoad } from './$types'

/** One bot the signed-in person manages, its workflows, and its secrets by name. */
export const load: PageServerLoad = async ({ locals, cookies, params, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  const { bot, workflows, secrets } = await dashboardApi<BotAnswer>(
    locals,
    cookies,
    `bots/${encodeURIComponent(params.bot)}/workflows`,
  )
  return { bot, workflows: workflows.workflows, secrets }
}

const field = (form: FormData, name: string) => String(form.get(name) ?? '')

/** Set or delete one of the bot's secrets. A value never comes back, not even after it's set. */
export const actions: Actions = {
  setSecret: async ({ locals, cookies, params, request }) => {
    const form = await request.formData()
    const name = field(form, 'name').trim()
    const refused = await dashboardChange(
      locals,
      cookies,
      `bots/${encodeURIComponent(params.bot)}/secrets/set`,
      { name, value: field(form, 'value') },
    )
    return refused === undefined ? { done: `${name} is set.` } : fail(422, { refused, name })
  },
  deleteSecret: async ({ locals, cookies, params, request }) => {
    const name = field(await request.formData(), 'name')
    const refused = await dashboardChange(
      locals,
      cookies,
      `bots/${encodeURIComponent(params.bot)}/secrets/delete`,
      { name },
    )
    return refused === undefined ? { done: `${name} is deleted.` } : fail(422, { refused })
  },
}
