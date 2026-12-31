// How bot hosts hand events and ticks to the dispatch Worker (apps/dispatch), which runs them as
// user Workers on Cloudflare and records them. Workers-safe: the dispatch Worker reads the same
// shapes. See apps/docs/research/workers-for-platforms.md.
import type { Denial } from './broker.ts'
import type { ScriptGrants } from './grants.ts'
import type { RouteRequest, ScriptOutcome, WorkflowTrigger } from './isolate-host.ts'
import { EVENT_TIMEOUT_MS } from './runs.ts'

/** Where bot hosts post runs on the dispatch Worker. */
export const RUNS_PATH = '/runs'
/** Where bot hosts post scripts and publish probes. */
export const SCRIPTS_PATH = '/scripts'
/** The longest a script may run, as `discord_script_run` allows. */
export const SCRIPT_TIMEOUT_LIMIT_MS = 120_000
/** How many of a script's refused calls its agent is told, wherever it ran. */
export const DENIALS_REPORTED = 20

/**
 * Agent code that runs once in a user Worker of its own, uploaded for the run and deleted after:
 * a `script`, under `grants`, or a publish `probe`, which loads a workflow to report what it
 * listens for and may call nothing.
 */
export interface DispatchedScript {
  readonly kind: 'script' | 'probe'
  readonly botId: string
  /** The bot's own user, which the run's client reports as `client.user`. */
  readonly user: unknown
  /** The agent's code as the runtime's `script.js`, a CommonJS module. */
  readonly script: string
  readonly grants: ScriptGrants
  readonly timeoutMs: number
  /**
   * The mark (`tokenMark`) of the token the agent's call was verified with, once storage holds
   * it, so a broker that cached an older token reads the bot's token again before acting.
   */
  readonly tokenMark?: string
}

/** How a script or probe ended, and the calls it was refused, for the agent. */
export interface ScriptResult {
  readonly outcome: ScriptOutcome
  readonly denied: ReadonlyArray<Denial>
}
/** Where bot hosts ask the dispatch Worker to upload a revision they are about to enable. */
export const DEPLOY_PATH = '/deploy'
/** Where bot hosts ask the dispatch Worker to delete user Workers nothing runs anymore. */
export const RETIRE_PATH = '/retire'
/** Where bot hosts run an agent's SQL against a bot's D1 database. */
export const DATABASE_PATH = '/database'
/** Where bot hosts post route requests that reached them instead of the dispatch Worker. */
export const ROUTES_PATH = '/routes'
/**
 * Marks an answer as the route's own, whatever its status, so a bot host never passes on one from
 * Access or Cloudflare in between.
 */
export const ROUTE_ANSWER_HEADER = 'x-textile-route-answer'

/** An inbound request to a workflow's route, already read and bounded. */
export interface DispatchedRoute {
  readonly botId: string
  /** The workflow's name. */
  readonly name: string
  readonly request: RouteRequest
}

/** How long a preview token for a database write lasts, as for other destructive calls. */
export const DATABASE_PREVIEW_TTL_MS = 60_000
/** The most rows one statement's result shows an agent. */
export const DATABASE_ROWS_SHOWN = 100

/** SQL an agent runs against its bot's database: a read runs at once, a write after a preview. */
export interface DatabaseQuery {
  readonly botId: string
  readonly sql: string
  /** Values for the statement's `?` placeholders, as strings, which D1's query API takes. */
  readonly params?: ReadonlyArray<string>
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
  /**
   * Whether it changed the database, as D1 reports: a schema change can, writing no rows. A
   * dispatch Worker from before it reported this leaves it out; then anything but a plain read
   * counts as a change.
   */
  readonly changedDb?: boolean
}

/** A query's answer: what it returned, or, for a write without a token, what would run. */
export type DatabaseAnswer =
  | { readonly ran: true; readonly statements: ReadonlyArray<DatabaseStatement> }
  | {
      readonly ran: false
      readonly sql: string
      readonly params: ReadonlyArray<string>
      /** The database it would run against, or null when running it creates the bot's first. */
      readonly database: string | null
      readonly previewToken: string
      readonly expiresAt: string
    }

/** The statements SQLite runs without changing the database. */
const READ = /^(?:select|explain|values)\b/i

/**
 * `sql` past its leading whitespace and comments, without its trailing whitespace and `;`s, or
 * undefined when a comment is unfinished, which hides what runs. Linear in `sql`'s length.
 */
const statementsOf = (sql: string) => {
  let start = 0
  for (;;) {
    while (/\s/.test(sql.charAt(start))) start++
    if (sql.startsWith('--', start)) {
      const newline = sql.indexOf('\n', start + 2)
      if (newline === -1) return undefined
      start = newline + 1
    } else if (sql.startsWith('/*', start)) {
      const close = sql.indexOf('*/', start + 2)
      if (close === -1) return undefined
      start = close + 2
    } else {
      break
    }
  }

  let end = sql.length
  while (end > start && /[\s;]/.test(sql.charAt(end - 1))) end--
  return sql.slice(start, end)
}

/**
 * Whether `sql` only reads: one SELECT, EXPLAIN, or VALUES. Anything else takes a preview,
 * including every PRAGMA, since some change the database without `=` (`PRAGMA optimize`), and a
 * `WITH`, which may end in a write. A `;` before the end counts as a second statement, even inside
 * a string, so doubt always falls on the side of a preview. An unfinished comment is a write.
 */
export const readsOnly = (sql: string) => {
  const statements = statementsOf(sql)
  return statements !== undefined && !statements.includes(';') && READ.test(statements)
}

/** One SQLite name: quoted in any of its three ways, or bare. Never a string literal. */
const NAME = '(?:"[^"]*"|`[^`]*`|\\[[^\\]]*\\]|[a-z_][\\w$]*)'

/**
 * A write's leading keywords and the whole name of the table, index, view, or trigger it names,
 * schema included, as `main.scores`, ending where the statement goes on.
 */
const WRITE = new RegExp(
  `^(insert(?:\\s+or\\s+[a-z]+)?\\s+into|replace\\s+into|update(?:\\s+or\\s+[a-z]+)?|delete\\s+from|create\\s+(?:temp(?:orary)?\\s+)?(?:unique\\s+)?(?:table|index|view|trigger)(?:\\s+if\\s+not\\s+exists)?|drop\\s+(?:table|index|view|trigger)(?:\\s+if\\s+exists)?|alter\\s+table)\\s+(${NAME})(?:\\s*\\.\\s*(${NAME}))?(?=[\\s(;]|$)`,
  'i',
)

/**
 * What a write did, in words that never carry a value, for a bot's change log: its statement and
 * what it names, as `INSERT INTO users`, or its first keyword alone, as `WITH`. A second statement
 * adds "and more", as `readsOnly` counts one.
 */
export const writeSummary = (sql: string) => {
  const statements = statementsOf(sql) ?? ''
  const named = WRITE.exec(statements)
  const summary =
    named?.[1] !== undefined && named[2] !== undefined
      ? `${named[1].replace(/\s+/g, ' ').toUpperCase()} ${[named[2], named[3]].filter(Boolean).join('.')}`
      : (/^[a-z]+/i.exec(statements)?.[0].toUpperCase() ?? 'SQL')
  return statements.includes(';') ? `${summary} and more` : summary
}

/** Why D1's query API refuses `params`, or undefined: it takes them as strings only. */
export const paramsRefusal = (params: ReadonlyArray<unknown>) =>
  params.every((param) => typeof param === 'string')
    ? undefined
    : 'Each parameter is a string, as D1\'s query API takes them. Write a number as text, like "100", which a numeric column stores as a number, and write NULL in the SQL itself.'

/** One enabled workflow revision, by its bot, workflow, and number. */
export interface DispatchedRevision {
  readonly botId: string
  readonly workflowId: string
  readonly revision: number
}

/** A stored workflow revision to upload, enabled or not, by its bot, workflow, name, and number. */
export interface DeployedRevision extends DispatchedRevision {
  readonly name: string
}

/**
 * User Workers to delete: every one of a deleted or disabled workflow's, or, with `revision`, the
 * one of a revision another just replaced.
 */
export interface RetiredWorkers {
  readonly botId: string
  readonly workflowId: string
  readonly revision?: number
}

/** One run of one workflow revision, for one Gateway event, schedule tick, or scheduled call. */
export interface DispatchedRun extends DispatchedRevision {
  /** The bot's own user, which the run's client reports as `client.user`. */
  readonly user: unknown
  readonly input: WorkflowTrigger
  /** When a shard received the event, or the schedule fell due here, in epoch milliseconds. */
  readonly receivedAt: number
}

/** The dispatch Worker, as a bot host uses it. */
export interface Dispatch {
  /**
   * Run one run there, resolving once it ended and was recorded. Rejects when it may not have
   * happened: refused, or its answer lost. A `RevisionReplaced` says it didn't.
   */
  readonly run: (run: DispatchedRun, signal: AbortSignal) => Promise<void>
  /**
   * Upload a revision's user Worker before it is enabled, so a revision that can't be uploaded is
   * never enabled and its first run doesn't wait for it. Rejects with Cloudflare's reason.
   */
  readonly deploy: (revision: DeployedRevision) => Promise<void>
  /**
   * Delete user Workers nothing runs: a deleted or disabled workflow's at once, and a replaced
   * revision's after a grace period, so its runs in flight finish. A Worker that's running again
   * by then stays.
   */
  readonly retire: (workers: RetiredWorkers) => Promise<void>
  /**
   * Run SQL against the bot's database. Rejects with a `DatabaseRefusal` when the query is the
   * agent's to fix, such as a bad statement or a spent preview token.
   */
  readonly query: (query: DatabaseQuery) => Promise<DatabaseAnswer>
  /** Run a script or probe there, resolving with how it ended. */
  readonly script: (script: DispatchedScript, signal: AbortSignal) => Promise<ScriptResult>
  /**
   * Serve a route request there, resolving with its answer, whatever its status. Rejects when the
   * dispatch Worker didn't answer it.
   */
  readonly route: (route: DispatchedRoute, signal: AbortSignal) => Promise<Response>
}

/** The dispatch Worker refused a database query for a reason the agent can fix. */
export class DatabaseRefusal extends Error {
  override name = 'DatabaseRefusal'
}

/** The dispatch Worker ran nothing, since the revision posted isn't its workflow's enabled one. */
export class RevisionReplaced extends Error {
  override name = 'RevisionReplaced'
}

/** HTTP status the dispatch Worker answers a run of a revision that isn't enabled with. */
export const NOT_ENABLED = 409

/** HTTP status the dispatch Worker answers a refused database query with. */
export const DATABASE_REFUSED = 422

/** Where the dispatch Worker is, and what lets a bot host in. */
export interface DispatchConnection {
  readonly url: string
  /** The dispatch Worker's `DISPATCH_SECRET`. */
  readonly secret: string
  /** The Cloudflare Access service token in front of it, when one guards it. */
  readonly access?: { readonly clientId: string; readonly clientSecret: string }
  /**
   * How requests reach it: the global `fetch` by default, or a Worker's service binding to it,
   * which stays inside Cloudflare, so `url` then only names the paths.
   */
  readonly fetch?: (request: Request) => Promise<Response>
}

/** Past a run's own deadline, the time its answer may take to come back. */
const ANSWER_MARGIN_MS = 15_000
/** An upload, which can bundle a revision stored before bundles were, as publishing does. */
const DEPLOY_TIMEOUT_MS = 2 * 60 * 1000
/** D1's longest query, 30 seconds, plus a database's creation and the trip there and back. */
const QUERY_TIMEOUT_MS = 60_000
/** A deletion or tag change through Cloudflare's API, which an agent's call waits on. */
const RETIRE_TIMEOUT_MS = 15_000
/** How much of a failed answer an error quotes: enough for Cloudflare's reasons, not a whole page. */
const ANSWER_QUOTED_CHARS = 500

/** The dispatch Worker at `url`, as a bot host reaches it. */
export const remoteDispatch = ({
  url,
  secret,
  access,
  fetch: send = (request) => fetch(request),
}: DispatchConnection): Dispatch => {
  const request = (path: string, body: unknown, signal: AbortSignal) =>
    send(
      new Request(new URL(path, url), {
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
        // A workflow may answer its route with a redirect status, which reaches its caller.
        redirect: 'manual',
        signal,
      }),
    )
  const post = async (path: string, body: unknown, signal: AbortSignal) => {
    const response = await request(path, body, signal)
    const answer = await response.text()
    if (response.status === DATABASE_REFUSED) {
      throw new DatabaseRefusal((JSON.parse(answer) as { error: string }).error)
    }
    if (response.status === NOT_ENABLED) {
      throw new RevisionReplaced('The dispatch Worker runs another revision, or none.')
    }
    if (!response.ok) {
      throw new Error(
        `The dispatch Worker answered ${response.status}: ${answer.slice(0, ANSWER_QUOTED_CHARS)}`,
      )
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
    retire: async (workers) => {
      await post(RETIRE_PATH, workers, AbortSignal.timeout(RETIRE_TIMEOUT_MS))
    },
    query: async (query) =>
      JSON.parse(await post(DATABASE_PATH, query, AbortSignal.timeout(QUERY_TIMEOUT_MS))),
    script: async (script, signal) => {
      // The upload comes first, and can take as long as an enable's.
      const deadline = DEPLOY_TIMEOUT_MS + script.timeoutMs + ANSWER_MARGIN_MS
      const answer = await post(
        SCRIPTS_PATH,
        script,
        AbortSignal.any([signal, AbortSignal.timeout(deadline)]),
      )
      return JSON.parse(answer) as ScriptResult
    },
    route: async (route, signal) => {
      const response = await request(ROUTES_PATH, route, signal)
      if (response.headers.has(ROUTE_ANSWER_HEADER)) return response
      await response.body?.cancel()
      throw new Error(`The dispatch Worker answered ${response.status}, not the route.`)
    },
  }
}
