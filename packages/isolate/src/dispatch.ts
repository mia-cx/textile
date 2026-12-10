// How bot hosts hand events and ticks to the dispatch Worker (apps/dispatch), which runs them as
// user Workers on Cloudflare and records them. Workers-safe: the dispatch Worker reads the same
// shapes. See apps/docs/research/workers-for-platforms.md.
import type { GatewayEvent, ScheduleTick } from './isolate-host.ts'
import { EVENT_TIMEOUT_MS } from './runs.ts'

/** Where bot hosts post runs on the dispatch Worker. */
export const RUNS_PATH = '/runs'

/** One run of one workflow revision, for one Gateway event or schedule tick. */
export interface DispatchedRun {
  readonly botId: string
  readonly workflowId: string
  readonly revision: number
  /** The bot's own user, which the run's client reports as `client.user`. */
  readonly user: unknown
  readonly input: { readonly event: GatewayEvent } | { readonly tick: ScheduleTick }
  /** When a shard received the event, or the tick fell due here, in epoch milliseconds. */
  readonly receivedAt: number
}

/**
 * Runs one run on the dispatch Worker, resolving once it ended there and was recorded. It rejects
 * when the run may not have happened: refused, or its answer lost.
 */
export type Dispatch = (run: DispatchedRun, signal: AbortSignal) => Promise<void>

/** Where the dispatch Worker is, and what lets a bot host in. */
export interface DispatchConnection {
  readonly url: string
  /** The dispatch Worker's `DISPATCH_SECRET`. */
  readonly secret: string
  /** The Cloudflare Access service token in front of it, when one guards it. */
  readonly access?: { readonly clientId: string; readonly clientSecret: string }
}

/** Past a run's own deadline, the time its answer may take to come back. */
const ANSWER_MARGIN_MS = 15_000

/** Posts each run to the dispatch Worker at `url`, as a bot host does. */
export const remoteDispatch =
  ({ url, secret, access }: DispatchConnection): Dispatch =>
  async (run, signal) => {
    const response = await fetch(new URL(RUNS_PATH, url), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        ...(access && {
          'CF-Access-Client-Id': access.clientId,
          'CF-Access-Client-Secret': access.clientSecret,
        }),
      },
      body: JSON.stringify(run),
      signal: AbortSignal.any([signal, AbortSignal.timeout(EVENT_TIMEOUT_MS + ANSWER_MARGIN_MS)]),
    })
    const answer = await response.text()
    if (!response.ok) {
      throw new Error(`The dispatch Worker answered ${response.status}: ${answer.slice(0, 200)}`)
    }
  }
