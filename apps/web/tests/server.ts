import { env } from 'cloudflare:workers'
import { existsSync } from 'node:fs'
import { DOCS } from './cloudflare-workers.ts'

/**
 * The built site, answering requests as the Worker does: SvelteKit's server from `pnpm build`, with the docs build
 * standing in for the Worker's static assets. The auth server is whatever `fetch` or `AUTH` binding the test fakes.
 */
const SERVER = new URL('../.svelte-kit/cloudflare-tmp/server.js', import.meta.url)
if (!existsSync(SERVER) || !existsSync(DOCS)) {
  throw new Error('Build the site first: `pnpm site:build` at the repository root.')
}

export const ORIGIN = 'https://textile.cx'
export const SESSION_KEY = Buffer.alloc(32, 7).toString('base64')
/** The auth server's origin. On staging it is not the site's own, so the tests keep them apart. */
export const AUTH_ORIGIN = 'https://auth.test'

Object.assign(env, { AUTH_URL: AUTH_ORIGIN, SESSION_KEY })

export { env }

const { server } = await import(/* @vite-ignore */ SERVER.href)
await server.init({ env, read: () => null })

/** One request to the site, as a browser, an agent, or a crawler sends it. */
export async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return server.respond(new Request(new URL(path, ORIGIN), init), {
    getClientAddress: () => '127.0.0.1',
  })
}

/** The cookies a response sets, as one `Cookie` header. */
export const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')
