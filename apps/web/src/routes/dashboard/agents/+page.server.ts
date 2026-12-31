import { type AgentsAnswer, dashboardApi, dashboardChange } from '#lib/server/dashboard.ts'
import type { Actions, PageServerLoad } from './$types'

/** The agents the signed-in person connected. The layout has the bots they used, by name. */
export const load: PageServerLoad = ({ locals, cookies }) =>
  dashboardApi<AgentsAnswer>(locals, cookies, 'agents')

/** Revoke an agent: the auth server refuses its next request, and it can't renew its sign-in. */
export const actions: Actions = {
  revoke: async ({ locals, cookies, request }) => {
    const form = await request.formData()
    const id = encodeURIComponent(String(form.get('id') ?? ''))
    await dashboardChange(locals, cookies, `agents/${id}/revoke`)
    return { done: `${form.get('name')} is revoked.` }
  },
}
