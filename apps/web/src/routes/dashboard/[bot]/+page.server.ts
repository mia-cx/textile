import { fail, type RequestEvent } from '@sveltejs/kit'
import { dashboardChange } from '$lib/server/dashboard'
import type { Actions } from './$types'

const change = async (
  { locals, cookies, params }: RequestEvent<{ bot: string }>,
  what: 'keep-online' | 'go-offline',
) => {
  const path = `bots/${encodeURIComponent(params.bot)}/${what}`
  const refused = await dashboardChange(locals, cookies, path)
  return refused === undefined ? undefined : fail(422, { refused })
}

/** Keep the bot online without agent calls, or stop and take it offline. Its state shows what came of it. */
export const actions: Actions = {
  keepOnline: (event) => change(event, 'keep-online'),
  goOffline: (event) => change(event, 'go-offline'),
}
