import { fail } from '@sveltejs/kit'
import { dashboardChange } from '#lib/server/dashboard.ts'
import type { Actions } from './$types'

const field = (form: FormData, name: string) => String(form.get(name) ?? '')

/** Set or delete one of the bot's secrets. A secret's value never comes back, not even when it's refused. */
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
