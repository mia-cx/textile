// How bot hosts hand events and ticks to the dispatch Worker (apps/dispatch), which runs them as
// user Workers on Cloudflare and records them. Workers-safe: the dispatch Worker reads the same
// shapes. See apps/docs/research/workers-for-platforms.md.
import type { GatewayEvent, ScheduleTick } from './isolate-host.ts'
import { EVENT_TIMEOUT_MS } from './runs.ts'

/** Where bot hosts post runs on the dispatch Worker. */
export const RUNS_PATH = '/runs'
/** Where bot hosts ask the dispatch Worker to upload a newly enabled revision. */
export const DEPLOY_PATH = '/deploy'
/** Where bot hosts run an agent's SQL against a bot's D1 database. */
export const DATABASE_PATH = '/database'

/** How long a preview token for a database write lasts, as for other destructive calls. */
export const DATABASE_PREVIEW_TTL_MS = 60_000
/** The most rows one statement's result shows an agent. */
export const DATABASE_ROWS_SHOWN = 100

/** SQL an agent runs against its bot's database: a read runs at once, a write after a preview. */
export interface DatabaseQuery {
  readonly botId: string
  readonly sql: string
  /** Values for the statement's `?` placeholders. */
  readonly params?: ReadonlyArray<unknown>
  /** The token a preview of this exact write returned, which executing it spends. */
  readonly previewToken?: string
}

/** What D1 reports about one statement, as its query API returns it. */
export interface DatabaseStatement {
  /** Its rows, at most `DATABASE_ROWS_SHOWN`. */
  readonly rows: ReadonlyArray<Record<string, unknown>>
  /** How many rows it returned, shown or not. */
  readonly rowCount: number
  readonly rowsRead: number
  readonly rowsWritten: number
  readonly durationMs: number
  /** The database's size in bytes after it ran. */
  readonly sizeAfter: number | null
}

/** A query's answer: what it returned, or, for a write without a token, what would run. */
export type DatabaseAnswer =
  | { readonly ran: true; readonly statements: ReadonlyArray<DatabaseStatement> }
  | {
      readonly ran: false
      readonly sql: string
      readonly params: ReadonlyArray<unknown>
      /** The database it would run against, or null when running it creates the bot's first. */
      readonly database: string | null
      readonly previewToken: string
      readonly expiresAt: string
    }

/**
 * Whether `sql` only reads: one SELECT, EXPLAIN, VALUES, or PRAGMA without `=`. Anything else,
 * including a `WITH` that may end in a write, takes a preview. A `;` before the end counts as a
 * second statement, even inside a string, so doubt always falls on the side of a preview.
 */
export const readsOnly = (sql: string) => {
  let start = 0
  for (;;) {
    while (/\s/.test(sql.charAt(start))) start++
    if (sql.startsWith('--', start)) {
      const newline = sql.indexOf('\n', start + 2)
      if (newline === -1) return false
      start = newline + 1
    } else if (sql.startsWith('/*', start)) {
      const close = sql.indexOf('*/', start + 2)
      if (close === -1) return false
      start = close + 2
    } else {
      break
    }
  }

  let end = sql.length
  while (end > start && /[\s;]/.test(sql.charAt(end - 1))) end--
  const statement = sql.slice(start, end)
  if (statement.includes(';')) return false
  if (/^(select|explain|values)\b/i.test(statement)) return true
  return /^pragma\b/i.test(statement) && !statement.includes('=')
}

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
  /**
   * Run SQL against the bot's database. Rejects with a `DatabaseRefusal` when the query is the
   * agent's to fix, such as a bad statement or a spent preview token.
   */
  readonly query: (query: DatabaseQuery) => Promise<DatabaseAnswer>
}

/** The dispatch Worker refused a database query for a reason the agent can fix. */
export class DatabaseRefusal extends Error {
  override name = 'DatabaseRefusal'
}

/** HTTP status the dispatch Worker answers a refused database query with. */
export const DATABASE_REFUSED = 422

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
/** D1's longest query, 30 seconds, plus a database's creation and the trip there and back. */
const QUERY_TIMEOUT_MS = 60_000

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
    if (response.status === DATABASE_REFUSED) {
      throw new DatabaseRefusal((JSON.parse(answer) as { error: string }).error)
    }
    if (!response.ok) {
      throw new Error(`The dispatch Worker answered ${response.status}: ${answer.slice(0, 200)}`)
    }
    return answer
  }
  return {
    run: async (run, signal) => {
      await post(
        RUNS_PATH,
        run,
        AbortSignal.any([signal, AbortSignal.timeout(EVENT_TIMEOUT_MS + ANSWER_MARGIN_MS)]),
      )
    },
    deploy: async (revision) => {
      await post(DEPLOY_PATH, revision, AbortSignal.timeout(DEPLOY_TIMEOUT_MS))
    },
    query: async (query) =>
      JSON.parse(await post(DATABASE_PATH, query, AbortSignal.timeout(QUERY_TIMEOUT_MS))),
  }
}
