// How bot hosts hand events and ticks to the dispatch Worker (apps/dispatch), which runs them as
// user Workers on Cloudflare and records them. Workers-safe: the dispatch Worker reads the same
// shapes. See apps/docs/research/workers-for-platforms.md.
import type { GatewayEvent, ScheduleTick } from './isolate-host.ts'
import { EVENT_TIMEOUT_MS } from './runs.ts'

/** Where bot hosts post runs on the dispatch Worker. */
export const RUNS_PATH = '/runs'
/** Where bot hosts ask the dispatch Worker to upload a newly enabled revision. */
export const DEPLOY_PATH = '/deploy'

/** One enabled workflow revision, by its bot, workflow, and number. */
export interface DispatchedRevision {
  readonly botId: string
  readonly workflowId: string
  readonly revision: number
}

/** One run of one workflow revision, for one Gateway event or schedule tick. */
export interface DispatchedRun extends DispatchedRevision {
  /** The bot's own user, which the run's client reports as `client.user`. */
  readonly user: unknown
  readonly input: { readonly event: GatewayEvent } | { readonly tick: ScheduleTick }
  /** When a shard received the event, or the tick fell due here, in epoch milliseconds. */
  readonly receivedAt: number
}

/** The dispatch Worker, as a bot host uses it. */
export interface Dispatch {
  /**
   * Run one run there, resolving once it ended and was recorded. Rejects when it may not have
   * happened: refused, or its answer lost.
   */
  readonly run: (run: DispatchedRun, signal: AbortSignal) => Promise<void>
  /** Upload a newly enabled revision's user Worker, so its first run doesn't wait for it. */
  readonly deploy: (revision: DispatchedRevision) => Promise<void>
}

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
/** An upload, which can bundle a revision stored before bundles were, as publishing does. */
const DEPLOY_TIMEOUT_MS = 2 * 60 * 1000

/** The dispatch Worker at `url`, as a bot host reaches it. */
export const remoteDispatch = ({ url, secret, access }: DispatchConnection): Dispatch => {
  const post = async (path: string, body: unknown, signal: AbortSignal) => {
    const response = await fetch(new URL(path, url), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        ...(access && {
          'CF-Access-Client-Id': access.clientId,
          'CF-Access-Client-Secret': access.clientSecret,
        }),
      },
      body: JSON.stringify(body),
      signal,
    })
    const answer = await response.text()
    if (!response.ok) {
      throw new Error(`The dispatch Worker answered ${response.status}: ${answer.slice(0, 200)}`)
    }
  }
  return {
    run: (run, signal) =>
      post(
        RUNS_PATH,
        run,
        AbortSignal.any([signal, AbortSignal.timeout(EVENT_TIMEOUT_MS + ANSWER_MARGIN_MS)]),
      ),
    deploy: (revision) => post(DEPLOY_PATH, revision, AbortSignal.timeout(DEPLOY_TIMEOUT_MS)),
  }
}
