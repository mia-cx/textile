import type { LayoutServerLoad } from './$types'

/** Whether someone is signed in, and whether this site has a dashboard, which decide what the header offers them. */
export const load: LayoutServerLoad = ({ locals }) => ({
  signedIn: locals.session !== undefined,
  dashboard: locals.env.DASHBOARD === 'on',
})
