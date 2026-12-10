import type { BuiltWorkflow, Bundler } from './bundle.ts'
import { ScriptBuildError } from './errors.ts'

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
  ({ url, secret, fetch: send = (request) => fetch(request) }: BundlerConnection): Bundler =>
  async (workflow) => {
    const response = await send(
      new Request(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body: JSON.stringify(workflow),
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
    return (await response.json()) as BuiltWorkflow
  }
