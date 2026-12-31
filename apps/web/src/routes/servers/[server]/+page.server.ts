import { error, fail } from '@sveltejs/kit'
import { dashboardApi, dashboardChange } from '#lib/server/dashboard.ts'
import type { ServerAnswer } from '#lib/server/servers.ts'
import { changesBetween, type Shown, sent } from '#lib/settings.ts'
import type { Actions, PageServerLoad } from './$types'

export const load: PageServerLoad = async ({ locals, cookies, params, parent }) => {
  // It sends someone signed out to sign in first.
  await parent()
  return dashboardApi<ServerAnswer>(locals, cookies, `servers/${encodeURIComponent(params.server)}`)
}

/** The feature a form is for, as `<bot>/<workflow>/<feature>`, which also names its panel. */
const featureIn = (form: FormData) => String(form.get('feature') ?? '')

const pathTo = (server: string, feature: string) => {
  const [bot = '', ...rest] = feature.split('/')
  return `servers/${[server, 'bots', bot, ...rest].map(encodeURIComponent).join('/')}`
}

/** The controls as the page showed them, which the form carries. The auth server checks whatever they ask for. */
const shownIn = (form: FormData): ReadonlyArray<Shown> => {
  const incomplete = () => error(400, 'That form was incomplete. Reload the page and try again.')
  try {
    const shown: unknown = JSON.parse(String(form.get('shown')))
    return Array.isArray(shown) ? shown : incomplete()
  } catch {
    return incomplete()
  }
}

/**
 * Change one feature's settings in the server, or turn it off, which forgets them. Only what the person changed is
 * asked for, so what someone else set meanwhile, or a role above the person's own, stays as it is. A refused form comes
 * back as it was filled in.
 */
export const actions: Actions = {
  set: async ({ locals, cookies, params, request }) => {
    const form = await request.formData()
    const feature = featureIn(form)
    const shown = shownIn(form)
    const now = sent(form, shown)
    const refused = await dashboardChange(
      locals,
      cookies,
      `${pathTo(params.server, feature)}/set`,
      { changes: changesBetween(shown, now) },
    )
    return refused === undefined
      ? { feature, done: 'Saved' }
      : fail(422, { feature, refused, filled: { shown, now } })
  },
  reset: async ({ locals, cookies, params, request }) => {
    const feature = featureIn(await request.formData())
    const refused = await dashboardChange(
      locals,
      cookies,
      `${pathTo(params.server, feature)}/reset`,
    )
    return refused === undefined
      ? { feature, done: 'Turned off' }
      : fail(422, { feature, refused, filled: undefined })
  },
}
