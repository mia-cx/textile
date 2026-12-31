import type { BuiltWorkflow, Bundler } from './bundle.ts'
import { ScriptBuildError } from './errors.ts'
import type { SourceScan } from './unsupported.ts'

/** Long enough to wait out one stalled build's turn and run its own. */
const REMOTE_TIMEOUT_MS = 10 * 60 * 1000

/** Where the bundling Worker answers, and the secret it lets callers in with. */
export interface BundlerConnection {
  readonly url: string
  readonly secret: string
  /**
   * How requests reach it: the global `fetch` by default, or a Worker's service binding to it,
   * which stays inside Cloudflare, so `url` then only names the path.
   */
  readonly fetch?: (request: Request) => Promise<Response>
}

/**
 * Publishing's bundler on Cloudflare (apps/bundler). It takes the workflow as JSON with
 * `Authorization: Bearer <BUNDLER_SECRET>` and answers its bundle, or 422 with the same message
 * and issues bundling here would throw.
 */
export const remoteBundler =
  (connection: BundlerConnection): Bundler =>
  (workflow) =>
    post<BuiltWorkflow>(connection, '/', workflow)

/** Where the bundling Worker compiles a one-off script's source. */
export const SCRIPT_PATH = '/script'
/** Where it finds what publishing warns about in a source: its Discord IDs and collectors. */
export const SCAN_PATH = '/ids'

/**
 * What else publishing and scripts need esbuild for, from the bundling Worker, for central on
 * Cloudflare, which can't run esbuild: compiling a script, as `compileScript` does, and finding
 * what publishing warns about in a source, as `scanSource` does.
 */
export const remoteScriptTools = (connection: BundlerConnection) => ({
  compileScript: async (source: string) =>
    (await post<{ code: string }>(connection, SCRIPT_PATH, { source })).code,
  scanSource: (source: string) => post<SourceScan>(connection, SCAN_PATH, { source }),
})

/** `body` posted to `path`: the answer, or the ScriptBuildError bundling here would throw. */
const post = async <A>(
  { url, secret, fetch: send = (request) => fetch(request) }: BundlerConnection,
  path: string,
  body: unknown,
): Promise<A> => {
  const response = await send(
    new Request(new URL(path, url), {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      // Builds take turns there; past this, a publish fails rather than waiting on a Worker that
      // stopped answering.
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    }),
  )
  if (response.status === 422) {
    const { message, issues } = (await response.json()) as {
      message: string
      issues: ReadonlyArray<string>
    }
    throw new ScriptBuildError(issues, message)
  }
  if (!response.ok) throw new Error(`The bundling Worker answered ${response.status}.`)
  return (await response.json()) as A
}
