import { type Cookies, error, redirect } from '@sveltejs/kit'
import { authFetch, signInConfig } from '#lib/server/auth.ts'
import { endSession } from '#lib/server/session.ts'

/** What Textile last saw of a shard's connection to Discord. */
export type ShardState = 'connecting' | 'ready' | 'resuming' | 'disconnected'

/** A bot the signed-in person manages, as the auth server's dashboard API lists it. */
export interface DashboardBot {
  readonly id: string
  /** Its Discord username, or null while Discord can't be asked. */
  readonly name: string | null
  readonly avatarUrl: string
  /** Textile is running its shards, which may still be connecting: not what Discord sees connected. */
  readonly running: boolean
  /**
   * Each shard's state by shard ID, null while unknown. Staging can deploy the site ahead of central, which until then
   * answers without these and `kept`.
   */
  readonly shards?: ReadonlyArray<ShardState | null>
  /** Someone keeps it online from here. */
  readonly kept?: boolean
  /** Discord refused its stored token. */
  readonly refused: boolean
  /** What the signed-in person may do with it: `view` only looks, as Discord's Read-only team role. */
  readonly role: 'manage' | 'view'
}

/** A workflow as a bot's page lists it. */
export interface WorkflowSummary {
  readonly name: string
  readonly latestRevision: number
  /** The revision that runs, or null while disabled. */
  readonly enabled:
    | ({
        readonly revision: number
        readonly events: ReadonlyArray<string>
        /** Its inbound HTTP route's path, or null without one. */
        readonly route: string | null
        /** Its Discord Activity's URL mapping target, or null when it carries none. */
        readonly activity: string | null
        readonly schedules: ReadonlyArray<string>
        /** The commands it registered, such as `/shop`. Missing from central from before them. */
        readonly commands?: ReadonlyArray<string>
      } & Uses)
    | null
}

/** What a workflow may use. */
export interface Uses {
  readonly grants: {
    readonly families: ReadonlyArray<string>
    readonly operations: ReadonlyArray<string>
    readonly hosts: ReadonlyArray<string>
    readonly agents: ReadonlyArray<string>
  }
  /** The names of the secrets it reads. */
  readonly secrets: ReadonlyArray<string>
  readonly database: boolean
}

/** The most a trusted repository's workflows may use. */
export interface Limit extends Uses {
  /** Whether they may answer the public, through an HTTP route or a Discord Activity. */
  readonly public: boolean
}

/** A GitHub repository the bot trusts to deploy. */
export interface TrustedRepository {
  readonly id: string
  /** `owner/name`. */
  readonly repository: string
  readonly branch: string
  /** The file in `.github/workflows/` that deploys. */
  readonly workflow: string
  readonly limit: Limit
  /** The Discord user ID of who added it. */
  readonly addedBy: string
  readonly addedAt: string
  /** Null before its first deploy. */
  readonly lastUsedAt: string | null
  /** Nothing deployed from it in time, so it has to be added again. */
  readonly lapsed: boolean
}

/** `bots/<bot>/repositories`: the repositories the bot trusts, and who is looking. */
export interface RepositoriesAnswer {
  readonly repositories: ReadonlyArray<TrustedRepository>
  /** The signed-in person's Discord user ID. */
  readonly viewer: string
}

/** A kept revision, newest first. */
export interface RevisionSummary {
  readonly revision: number
  /** The Discord user ID of who published it. */
  readonly publishedBy: string
  readonly publishedAt: string
  /** The agent that published it, by the name its client gave itself, or null when none was recorded. */
  readonly client: string | null
  /** The GitHub repository and commit it was deployed from, as `owner/name@sha`, or null. */
  readonly commit?: string | null
}

/** A revision with its source and what it may use. */
export interface Revision extends RevisionSummary, Uses {
  readonly source: string
  readonly packages: ReadonlyArray<string>
  readonly events: ReadonlyArray<string>
  readonly schedules: ReadonlyArray<string>
  /** The commands enabling it registers, such as `/shop`. Missing from central from before them. */
  readonly commands?: ReadonlyArray<string>
  readonly route: boolean
  readonly activity: boolean
}

/** One run of a workflow, with its logs, tokens and secrets already redacted. */
export interface Run {
  readonly id: number
  readonly revision: number
  readonly event: string
  readonly outcome: 'completed' | 'threw' | 'timed_out' | 'crashed' | 'skipped'
  readonly error: string | null
  readonly logs: ReadonlyArray<string>
  readonly receivedAt: string
  readonly finishedAt: string
  /** The code on a developer's computer ran, which can differ from the revision's. */
  readonly local?: boolean
}

/** One of a bot's newest runs, across its workflows, as its overview lists them: without logs. */
export interface RunSummary extends Omit<Run, 'logs'> {
  readonly workflowName: string
}

/** `bots`: the bots the person manages. */
export interface BotsAnswer {
  readonly bots: ReadonlyArray<DashboardBot>
}

/** An agent the signed-in person connected. */
export interface ConnectedAgent {
  readonly id: string
  /** What its client called itself when it registered: anyone can pick any name. */
  readonly name: string
  readonly connectedAt: string
  /** Null before its first request. */
  readonly lastUsedAt: string | null
  /** The IDs of the bots it called Textile as. */
  readonly bots: ReadonlyArray<string>
}

/** `agents`: the agents the person connected, most recently used first. */
export interface AgentsAnswer {
  readonly agents: ReadonlyArray<ConnectedAgent>
}

/** `invite`: the signed-in person's own invite link. */
export interface InviteAnswer {
  readonly code: string
  readonly left: number
  readonly limit: number
}

/** What `usage` counts, each a total over everyone. `waitlistEntries` is there only where a waitlist is. */
export type UsageMetric =
  | 'peopleWithAccess'
  | 'activeDay'
  | 'active7Days'
  | 'active30Days'
  | 'waitlistEntries'
  | 'agents'
  | 'bots'
  | 'botsKeptOnline'
  | 'botsWithWorkflows'
  | 'enabledWorkflows'
  | 'publishes'
  | 'runs'
export type UsageTotals = Readonly<Partial<Record<UsageMetric, number>>>

/** `usage`: how much Textile is used, now and on each of the newest 90 recorded days, oldest first. Only its owner gets one. */
export interface UsageAnswer {
  readonly now: UsageTotals
  /** `day` is a UTC date, such as `2027-01-02`. A day that wasn't recorded is missing. */
  readonly days: ReadonlyArray<{ readonly day: string; readonly totals: UsageTotals }>
}

/** A bot's secret as listed: its name and when it was set, never its value. */
export interface Secret {
  readonly name: string
  readonly setAt: string
}

/** Work a workflow scheduled with `schedule()`, waiting to run. */
export interface Schedule {
  readonly id: string
  /** The top-level export it calls. */
  readonly handler: string
  /** The cron it repeats on, in UTC, or null for a one-off. */
  readonly cron: string | null
  readonly dueAt: string
  /** Its payload's size as JSON, in bytes; the payload itself can carry a secret, so it's never shown. */
  readonly payloadBytes: number
}

/** A change to a bot, who made it, and where from, newest first. */
export interface Change {
  /** The workflow it changed, or null for a change to the whole bot, such as to a secret. */
  readonly workflowName: string | null
  readonly action:
    | 'publish'
    | 'enable'
    | 'disable'
    | 'delete'
    | 'set-secret'
    | 'delete-secret'
    | 'set-value'
    | 'delete-value'
    | 'cancel-schedule'
    | 'write-database'
    | 'set-token'
    | 'keep-online'
    | 'go-offline'
    | 'set-settings'
    | 'reset-settings'
    | 'trust-repository'
    | 'untrust-repository'
    | 'develop'
  /** The revision published or enabled; null for every other change. */
  readonly revision: number | null
  /**
   * What it touched, never a value: a secret's name, a stored value's key, a schedule's handler,
   * a database write's statement and table, or a feature and the server it was configured in.
   */
  readonly subject: string | null
  /** The Discord user ID of who made it. */
  readonly actorId: string
  /** Null for a change recorded before sources were. */
  readonly via: 'agent' | 'dashboard' | 'github' | null
  /** The GitHub repository and commit it came from, as `owner/name@sha`, or null. */
  readonly commit?: string | null
  readonly at: string
}

/**
 * `bots/<bot>/workflows`: one bot, its workflows and their recent changes, its newest runs, its secrets by name, and
 * who is looking.
 */
export interface BotAnswer {
  readonly bot: DashboardBot
  readonly workflows: {
    readonly workflows: ReadonlyArray<WorkflowSummary>
    readonly changes: ReadonlyArray<Change>
  }
  readonly runs: ReadonlyArray<RunSummary>
  readonly secrets: ReadonlyArray<Secret>
  /** The signed-in person's Discord user ID. */
  readonly viewer: string
}

/** `bots/<bot>/workflows/<name>`: one workflow's kept revisions, newest runs, and pending schedules. */
export interface WorkflowAnswer {
  readonly revisions: ReadonlyArray<RevisionSummary>
  readonly runs: ReadonlyArray<Run>
  readonly schedules: ReadonlyArray<Schedule>
  /** The signed-in person's Discord user ID. */
  readonly viewer: string
}

/** `bots/<bot>/workflows/<name>/values?after=<key>`: a page of its stored values, as JSON text. */
export interface ValuesAnswer {
  readonly values: ReadonlyArray<{ readonly key: string; readonly value: string }>
  readonly more: boolean
}

/** `bots/<bot>/workflows/<name>/revisions/<n>`: one revision with its source. */
export interface RevisionAnswer {
  readonly revision: Revision
}

export const UNAVAILABLE = "This couldn't be loaded. Try again in a minute."

/**
 * Ask the auth server's dashboard API for `path`, as the signed-in person. Signed out, or with a sign-in it no longer
 * accepts, they go to sign in, and without access anymore, to the page that says so; either drops the session. What they
 * don't manage, or what isn't there, is 404.
 */
export async function dashboardApi<Answer>(
  locals: App.Locals,
  cookies: Cookies,
  path: string,
): Promise<Answer> {
  const response = await call(locals, cookies, path, {})
  if (!response.ok) error(502, UNAVAILABLE)
  return (await response.json()) as Answer
}

/**
 * Make a change through the dashboard API, such as `bots/<bot>/workflows/<name>/enable`, as the signed-in person.
 * Resolves to why it was refused, in the auth server's words, or undefined once done.
 */
export async function dashboardChange(
  locals: App.Locals,
  cookies: Cookies,
  path: string,
  body?: object,
): Promise<string | undefined> {
  const answer = await workflowChange(locals, cookies, path, body)
  return 'refused' in answer ? answer.refused : undefined
}

/** As `dashboardChange`, resolving once done to what to warn of: none from central from before warnings. */
export async function workflowChange(
  locals: App.Locals,
  cookies: Cookies,
  path: string,
  body: object = {},
): Promise<{ readonly refused: string } | { readonly warning: string | undefined }> {
  const response = await call(locals, cookies, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.ok) {
    const { warnings } = (await response.json()) as { warnings?: ReadonlyArray<string> }
    return { warning: warnings?.[0] }
  }
  if (response.status !== 422) error(502, "That didn't go through. Try again in a minute.")
  return { refused: ((await response.json()) as { error: string }).error }
}

/** What one statement returned, as D1 reports it. */
export interface Statement {
  /** Its rows, at most 100. */
  readonly rows: ReadonlyArray<Record<string, unknown>>
  /** How many rows it returned, shown or not. */
  readonly rowCount: number
  readonly rowsRead: number
  readonly rowsWritten: number
  readonly durationMs: number
}

/** A query's answer: what ran, or, for a write, the preview it needs confirmed with its token. */
export type QueryAnswer =
  | { readonly ran: true; readonly statements: ReadonlyArray<Statement> }
  | {
      readonly ran: false
      readonly sql: string
      /** The database it would run against, or null when running it creates the bot's first. */
      readonly database: string | null
      readonly previewToken: string
      readonly expiresAt: string
    }

/**
 * Query the bot's database through the dashboard API, as the signed-in person: a `GET` of `path`, or with `body`, a
 * `POST`. Resolves to the answer, or to why it was refused, in the database's own words.
 */
export async function dashboardQuery<Answer = QueryAnswer>(
  locals: App.Locals,
  cookies: Cookies,
  path: string,
  body?: object,
): Promise<{ readonly answer: Answer } | { readonly refused: string }> {
  const response = await call(
    locals,
    cookies,
    path,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
  if (response.status === 422)
    return { refused: ((await response.json()) as { error: string }).error }
  if (!response.ok) error(502, UNAVAILABLE)
  return { answer: (await response.json()) as Answer }
}

/** One dashboard API request, as the signed-in person, sending them to sign in or 404 as `dashboardApi` says. */
export async function call(locals: App.Locals, cookies: Cookies, path: string, init: RequestInit) {
  if (locals.env.DASHBOARD !== 'on') error(404, 'Not found')
  if (locals.session === undefined) redirect(303, '/login')
  const { issuer } = signInConfig(locals.env)
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${locals.session.token}`)
  const response = await authFetch(locals.env, `${issuer}/api/dashboard/${path}`, {
    ...init,
    headers,
  }).catch(() => error(502, UNAVAILABLE))
  if (response.status === 401) {
    endSession(cookies)
    redirect(303, '/login')
  }
  // Their access was taken away. The servers' API answers 403 for a reason of its own, so the body decides.
  if (response.status === 403) {
    const refusal = (await response.clone().json()) as { error?: string }
    if (refusal.error === 'access_denied') {
      endSession(cookies)
      redirect(303, '/access?removed')
    }
  }
  if (response.status === 404) error(404, 'Not found')
  return response
}
