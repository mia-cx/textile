import { createHash, timingSafeEqual } from 'node:crypto'
import { type Call, decode, encode, FEED_PATH, OPT_OUTS_PATH, RPC_PATH } from '../wire.ts'
import { type Env, methods, state } from './methods.ts'

export { State } from './state.ts'

const digest = (text: string) => createHash('sha256').update(text).digest()

const authorized = (request: Request, { STORAGE_SECRET: secret }: Env) =>
  secret !== undefined &&
  secret !== '' &&
  timingSafeEqual(digest(request.headers.get('Authorization') ?? ''), digest(`Bearer ${secret}`))

/**
 * The storage Worker bot hosts call for everything they store, over HTTPS with a shared secret.
 * `GET /` answers 204 once a caller is let in.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!authorized(request, env)) return new Response('Unauthorized', { status: 401 })
    const { pathname } = new URL(request.url)
    if (pathname === FEED_PATH || pathname === OPT_OUTS_PATH) return state(env).fetch(request)
    if (pathname !== RPC_PATH || request.method !== 'POST')
      return new Response(null, { status: pathname === '/' ? 204 : 404 })
    const { method, args } = decode(await request.text()) as Call
    const run = methods(env)[method as keyof ReturnType<typeof methods>] as
      | ((...args: unknown[]) => Promise<unknown>)
      | undefined
    if (run === undefined) return Response.json({ error: `No method ${method}` }, { status: 404 })
    try {
      return new Response(encode({ result: await run(...args) }))
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      )
    }
  },
}
