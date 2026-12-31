import { serversOf } from '#lib/server/servers.ts'
import type { PageServerLoad } from './$types'

export const load: PageServerLoad = async ({ locals, cookies, parent }) => {
  // It sends someone signed out to sign in first.
  await parent()
  return { servers: await serversOf(locals, cookies) }
}
