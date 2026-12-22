import { fail } from '@sveltejs/kit'
import { dashboardQuery } from '#lib/server/dashboard.ts'
import type { Actions } from './$types'

/** Replace the bot's token after a reset in the Developer Portal. The token never comes back, not even when refused. */
export const actions: Actions = {
  replaceToken: async ({ locals, cookies, params, request }) => {
    const brought = await dashboardQuery<{ readonly botId: string }>(locals, cookies, 'tokens', {
      token: String((await request.formData()).get('token') ?? ''),
      bot: params.bot,
    })
    return 'answer' in brought
      ? { done: 'Textile is bringing the bot online with the new token.' }
      : fail(422, { refused: brought.refused })
  },
}
