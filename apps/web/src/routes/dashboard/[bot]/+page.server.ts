import { fail } from '@sveltejs/kit'
import {
  type BotAnswer,
  dashboardApi,
  dashboardChange,
  dashboardQuery,
} from '$lib/server/dashboard'
import type { Actions, PageServerLoad } from './$types'

/** One bot the signed-in person manages: its workflows and their recent changes, and its secrets by name. */
export const load: PageServerLoad = async ({ locals, cookies, params, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  const { bot, workflows, secrets, viewer } = await dashboardApi<BotAnswer>(
    locals,
    cookies,
    `bots/${encodeURIComponent(params.bot)}/workflows`,
  )
  return { bot, workflows: workflows.workflows, changes: workflows.changes, secrets, viewer }
}

const field = (form: FormData, name: string) => String(form.get(name) ?? '')

/** Where on the page a change was made, so its answer shows there. */
type Where = 'secrets' | 'token'

/**
 * Set or delete one of the bot's secrets, or replace its token. Neither a secret's value nor a token ever comes back,
 * not even when it's refused.
 */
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
    const where: Where = 'secrets'
    return refused === undefined
      ? { where, done: `${name} is set.` }
      : fail(422, { where, refused, name })
  },
  deleteSecret: async ({ locals, cookies, params, request }) => {
    const name = field(await request.formData(), 'name')
    const refused = await dashboardChange(
      locals,
      cookies,
      `bots/${encodeURIComponent(params.bot)}/secrets/delete`,
      { name },
    )
    const where: Where = 'secrets'
    return refused === undefined
      ? { where, done: `${name} is deleted.` }
      : fail(422, { where, refused })
  },
  replaceToken: async ({ locals, cookies, params, request }) => {
    const brought = await dashboardQuery<{ readonly botId: string }>(locals, cookies, 'tokens', {
      token: field(await request.formData(), 'token'),
      bot: params.bot,
    })
    const where: Where = 'token'
    return 'answer' in brought
      ? { where, done: 'Textile is bringing the bot online with the new token.' }
      : fail(422, { where, refused: brought.refused })
  },
}
