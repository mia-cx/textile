import { fail } from '@sveltejs/kit'
import { type BotsAnswer, dashboardApi, dashboardQuery } from '$lib/server/dashboard'
import type { Actions, PageServerLoad } from './$types'

/** The bots the signed-in person manages. */
export const load: PageServerLoad = async ({ locals, cookies, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  return dashboardApi<BotsAnswer>(locals, cookies, 'bots')
}

/**
 * Add a bot by its token, as an agent's first call with it would: once Discord says it's the bot's, the bot is the
 * person's to manage. A bot Textile hasn't held a token for lists once a bot host stores it, a moment later, so the page
 * stays here and says so. The token never comes back, not even when it's refused.
 */
export const actions: Actions = {
  addBot: async ({ locals, cookies, request }) => {
    const brought = await dashboardQuery<{ readonly botId: string }>(locals, cookies, 'tokens', {
      token: String((await request.formData()).get('token') ?? ''),
    })
    if ('refused' in brought) return fail(422, { refused: brought.refused })
    return {
      added: brought.answer.botId,
      done: "Discord accepted the token. The bot appears here once Textile brings it online, usually within a minute. If it hasn't by then, reload this page.",
    }
  },
}
