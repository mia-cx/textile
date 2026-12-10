import type { BuiltWorkflow, Bundler } from './bundle.ts'
import { ScriptBuildError } from './errors.ts'

/** Where the bundling Worker answers, and the secret it lets callers in with. */
export interface BundlerConnection {
  readonly url: string
  readonly secret: string
}

/**
 * Publishing's bundler on Cloudflare (apps/bundler). It takes the workflow as JSON with
 * `Authorization: Bearer <BUNDLER_SECRET>` and answers its bundle, or 422 with the same message
 * and issues bundling here would throw.
 */
export const remoteBundler =
  ({ url, secret }: BundlerConnection): Bundler =>
  async (workflow) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(workflow),
    })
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
