import { invitePath } from '#lib/server/auth.ts'
import { dashboardApi, dashboardChange, type InviteAnswer } from '#lib/server/dashboard.ts'
import type { Actions, PageServerLoad } from './$types'

/** The signed-in person's own invite link, and how many invites they have left. */
export const load: PageServerLoad = async ({ locals, cookies, url }) => {
  const { code, left, limit } = await dashboardApi<InviteAnswer>(locals, cookies, 'invite')
  return { link: `${url.origin}${invitePath(code)}`, left, limit }
}

/** Replace the link: the old one stops working at once. */
export const actions: Actions = {
  replace: async ({ locals, cookies }) => {
    await dashboardChange(locals, cookies, 'invite/replace')
    return { done: 'Your old link no longer works. This is your new one.' }
  },
}
