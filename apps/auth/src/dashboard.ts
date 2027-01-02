/**
 * The dashboard's API: what textile.cx shows a signed-in person about the bots they manage, and
 * the changes they make. The site reaches it through its service binding to this Worker, with the
 * person's relay token, at `/api/dashboard/*`. Reads:
 *
 * - `GET bots`: the bots they manage.
 * - `GET bots/<bot>/workflows`: one bot, its workflows as `discord_workflow_list` lists them, and
 *   its secrets by name.
 * - `GET bots/<bot>/workflows/<name>`: one workflow's kept revisions, recent runs with logs, and
 *   pending schedules.
 * - `GET bots/<bot>/workflows/<name>/revisions/<n>`: one revision, source included.
 * - `GET bots/<bot>/workflows/<name>/values?after=<key>`: its stored values, a page at a time.
 * - `GET bots/<bot>/database`: `{ tables, more }`, its tables and their SQL, the first 2,000.
 * - `GET bots/<bot>/database/tables/<table>?offset=<n>`: `{ rows, more }`, a page of its rows.
 * - `GET agents`: the agents they connected: each one's name, when it was connected and last used,
 *   and the IDs of the bots it used.
 * - `GET invite`: `{ code, left, limit }`, their own invite link and how many invites it has left.
 * - `GET usage`: `{ now, days }`, how much Textile is used, for its owner alone (`usage.ts`).
 * - `GET bots/<bot>/repositories`: the GitHub repositories it trusts to deploy.
 * - `POST bots/<bot>/database/query` (`{ sql, previewToken }`): SQL as `discord_database_query`
 *   runs it, a read at once and a write only with the token its preview answered.
 *
 * Changes, each a `POST` with a JSON body, made by the person as the MCP tools make them:
 *
 * - `bots/<bot>/workflows/<name>/enable` (`{ revision }`, the latest by default), `…/disable`,
 *   `…/delete`
 * - `bots/<bot>/workflows/<name>/values/set` (`{ key, value }`, value as JSON text),
 *   `…/values/delete` (`{ key }`)
 * - `bots/<bot>/workflows/<name>/schedules/cancel` (`{ id }`)
 * - `bots/<bot>/secrets/set` (`{ name, value }`), `bots/<bot>/secrets/delete` (`{ name }`)
 * - `bots/<bot>/repositories/trust` (`{ repository, branch, workflow, limit }`, the limit a
 *   `DeployLimit`), `bots/<bot>/repositories/<id>/remove`: only here, so no agent changes them.
 * - `bots/<bot>/keep-online`: keep it online without agent calls, bringing it online if it's
 *   offline. `bots/<bot>/go-offline`: stop that and take it offline now, unless its workflows are
 *   enabled; an agent's next call brings it back.
 * - `tokens` (`{ token, bot }`): bring a bot's token, adding the bot or replacing its token, once
 *   Discord says it's the bot's own and that the person manages the bot; with `bot`, only that bot's.
 * - `agents/<id>/revoke`: refuse one of the person's agents from its next request on.
 * - `invite/replace`: stop their invite link and make a new one.
 *
 * A refused change answers 422 with why, in the tools' words. One to a workflow, its data, or the
 * bot's secrets answers `{ done, warnings }`, the warnings in the tools' words too.
 */
import type { DatabaseAnswer, DatabaseQuery, WorkflowManager } from '@textile/isolate/cloud'
import type { Person } from '@textile/login'
import type {
  BotRole,
  DeployLimit,
  LinkedBot,
  ShardState,
  Storage,
  WorkflowGrants,
} from '@textile/storage'
import { commandLabel } from '@textile/storage'
import { botIdFromToken } from './hosts.ts'
import type { Repositories } from './repositories.ts'
import { refreshTeamsOf, TEAM_FRESH_MS } from './team.ts'
import type { Brought } from './token.ts'
import type { Usage } from './usage.ts'

/** Where the dashboard's API is served. */
export const DASHBOARD_PREFIX = '/api/dashboard/'

/** A bot as the dashboard lists it. */
export interface DashboardBot {
  readonly id: string
  /** Its Discord username, or null while Discord can't be asked. */
  readonly name: string | null
  readonly avatarUrl: string
  /**
   * Textile is running its shards, which may still be connecting or reconnecting: what Textile
   * keeps running, not what Discord sees connected.
   */
  readonly running: boolean
  /** What Textile last saw of each shard's Gateway connection, by shard ID, or null while unknown. */
  readonly shards: ReadonlyArray<ShardState | null>
  /** Someone keeps it online from here. */
  readonly kept: boolean
  /** Discord refused its stored token, so it stays offline until the token is replaced. */
  readonly refused: boolean
  /** What the signed-in person may do with it: change it, or only look. */
  readonly role: BotRole
}

export interface Dashboard {
  /** Answers a dashboard API request from `person`, who is signed in. */
  readonly serve: (request: Request, person: Person) => Promise<Response>
}

/** A change a person makes to a bot from the dashboard. */
export type DashboardChange =
  | { readonly kind: 'enable'; readonly workflow: string; readonly revision: number | undefined }
  | { readonly kind: 'disable' | 'delete'; readonly workflow: string }
  | {
      readonly kind: 'set-value'
      readonly workflow: string
      readonly key: string
      /** JSON text. */
      readonly value: string
    }
  | { readonly kind: 'delete-value'; readonly workflow: string; readonly key: string }
  | { readonly kind: 'cancel-schedule'; readonly workflow: string; readonly id: string }
  | { readonly kind: 'set-secret'; readonly secret: string; readonly value: string }
  | { readonly kind: 'delete-secret'; readonly secret: string }
  | { readonly kind: 'keep-online' | 'go-offline' }

/** A bot's workflows as the dashboard reaches them, through the manager the MCP tools use. */
export interface DashboardWorkflows {
  readonly manager: WorkflowManager
  /** Why `grants` name something Discord or Textile doesn't have, or undefined when they don't. */
  readonly unknownIn: (grants: WorkflowGrants) => Promise<string | undefined>
  /**
   * Make `change` to bot `botId` as `actorId`. Resolves to why it was refused, or once done what to
   * warn of, as the tools would say.
   */
  readonly change: (
    botId: string,
    actorId: string,
    change: DashboardChange,
  ) => Promise<{ readonly refused: string } | { readonly warnings: ReadonlyArray<string> }>
  /**
   * Run SQL against bot `botId`'s database as `actorId`, as `discord_database_query` does: a read
   * at once, a write only with the token its preview returned. Resolves to the answer, or to why
   * it was refused, as the tool would say.
   */
  readonly query: (
    botId: string,
    actorId: string,
    query: Omit<DatabaseQuery, 'botId'>,
  ) => Promise<{ readonly answer: DatabaseAnswer } | { readonly refused: string }>
}

/** A bot's Discord user, as far as the dashboard reads it. */
interface BotUser {
  readonly username: string
  readonly avatar: string | null
}

export const CDN = 'https://cdn.discordapp.com'
/** Discord's default avatars, picked by the user ID's timestamp bits. */
const DEFAULT_AVATARS = 6n
const ID_TIMESTAMP_SHIFT = 22n
/** How many of a workflow's runs its page shows: the newest. */
const RUNS_SHOWN = 50
/**
 * How many pending schedules a workflow's page shows: all a bot can have (`MAX_PENDING_SCHEDULES`),
 * so every one can be cancelled.
 */
const SCHEDULES_SHOWN = 1000
/** How many stored values a page of them holds. */
const VALUES_PER_PAGE = 50
/** How many rows a page of a table holds. */
const ROWS_PER_PAGE = 50
/** The rows one query answers with at most (`DATABASE_ROWS_SHOWN`), so the tables are read a page at a time. */
const CATALOG_PAGE = 100
/** How many pages of tables are read at most: far past any bot's. */
const CATALOG_PAGES = 20
/** Why a table can't be browsed: its name reads as more than one statement. */
const UNBROWSABLE = 'This table’s name holds a “;”, so it can only be read from the query console.'
/** The database's own tables, and the SQL that made each; SQLite's and D1's internals left out. */
const TABLES_SQL = `SELECT name, sql FROM sqlite_master
  WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
  ORDER BY name`

export const avatarUrl = (id: string, avatar: string | null) =>
  avatar === null
    ? `${CDN}/embed/avatars/${(BigInt(id) >> ID_TIMESTAMP_SHIFT) % DEFAULT_AVATARS}.png`
    : `${CDN}/avatars/${id}/${avatar}.png?size=128`

export const isBotUser = (user: unknown): user is BotUser =>
  typeof user === 'object' &&
  user !== null &&
  'username' in user &&
  typeof user.username === 'string' &&
  'avatar' in user &&
  (user.avatar === null || typeof user.avatar === 'string')

export const json = (status: number, body: unknown): Response =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
export const notFound = (): Response => json(404, { error: 'not_found' })
/** Someone whose role on the bot is `view` asked to change it. */
const viewOnly = () =>
  json(422, {
    error: 'You can see this bot but not change it: its Discord team gives you the Read-only role.',
  })
const invalid = (error: string) => json(400, { error })

/** A path's segments after the prefix, each decoded, or undefined when one won't decode. */
export const segmentsOf = (pathname: string) => {
  try {
    return pathname.slice(DASHBOARD_PREFIX.length).split('/').map(decodeURIComponent)
  } catch {
    return undefined
  }
}

/** A change's JSON body as fields, or none when it has no object. */
const fieldsOf = async (request: Request): Promise<Readonly<Record<string, unknown>>> => {
  const body: unknown = await request.json().catch(() => undefined)
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
}

const text = (fields: Readonly<Record<string, unknown>>, name: string) => {
  const value = fields[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** The most names of one kind a repository's limit lists. */
const LIMIT_NAMES = 200

/** The `limit` a repository is to be trusted with, or undefined when the body has no proper one. */
const limitIn = ({ limit }: Readonly<Record<string, unknown>>): DeployLimit | undefined => {
  const record = (value: unknown): Readonly<Record<string, unknown>> =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const { grants, secrets, database, public: isPublic } = record(limit)
  const { families, operations, hosts, agents } = record(grants)
  const names = (value: unknown): value is ReadonlyArray<string> =>
    Array.isArray(value) &&
    value.length <= LIMIT_NAMES &&
    value.every((name) => typeof name === 'string')
  return names(families) &&
    names(operations) &&
    names(hosts) &&
    names(agents) &&
    names(secrets) &&
    typeof database === 'boolean' &&
    typeof isPublic === 'boolean'
    ? { grants: { families, operations, hosts, agents }, secrets, database, public: isPublic }
    : undefined
}

type Fields = Readonly<Record<string, unknown>>
/** A change asked for, a 400 for a bad body, or undefined for a path that names none. */
type Asked = DashboardChange | Response | undefined

/** `secrets/<how>`: set or delete one of the bot's secrets. */
const secretChangeOf = (how: string | undefined, fields: Fields): Asked => {
  const secret = text(fields, 'name')
  if (secret === undefined) return invalid('invalid_secret_name')
  if (how === 'delete') return { kind: 'delete-secret', secret }
  if (how !== 'set') return undefined
  const value = text(fields, 'value')
  return value === undefined ? invalid('invalid_value') : { kind: 'set-secret', secret, value }
}

/** `workflows/<name>/enable|disable|delete`. */
const workflowChangeOf = (workflow: string, what: string | undefined, fields: Fields): Asked => {
  if (what === 'disable' || what === 'delete') return { kind: what, workflow }
  if (what !== 'enable') return undefined
  const asked = fields.revision
  if (asked === undefined) return { kind: 'enable', workflow, revision: undefined }
  return typeof asked === 'number' && Number.isSafeInteger(asked) && asked > 0
    ? { kind: 'enable', workflow, revision: asked }
    : invalid('invalid_revision')
}

/** `workflows/<name>/values/set|delete` and `workflows/<name>/schedules/cancel`. */
const dataChangeOf = (workflow: string, what: string, how: string, fields: Fields): Asked => {
  if (what === 'schedules' && how === 'cancel') {
    const id = text(fields, 'id')
    return id === undefined
      ? invalid('invalid_schedule')
      : { kind: 'cancel-schedule', workflow, id }
  }
  if (what !== 'values' || (how !== 'set' && how !== 'delete')) return undefined
  const key = text(fields, 'key')
  if (key === undefined) return invalid('invalid_key')
  if (how === 'delete') return { kind: 'delete-value', workflow, key }
  const value = fields.value
  return typeof value === 'string'
    ? { kind: 'set-value', workflow, key, value }
    : invalid('invalid_value')
}

/** The change a `POST` to `path`, after `bots/<bot>/`, asks for. */
const changeOf = (path: ReadonlyArray<string>, fields: Fields): Asked => {
  const [section, name, what, how] = path
  if ((section === 'keep-online' || section === 'go-offline') && path.length === 1)
    return { kind: section }
  if (section === 'secrets' && path.length === 2) return secretChangeOf(name, fields)
  if (section !== 'workflows' || name === undefined || what === undefined) return undefined
  if (path.length === 3) return workflowChangeOf(name, what, fields)
  return path.length === 4 && how !== undefined ? dataChangeOf(name, what, how, fields) : undefined
}

export const createDashboard = ({
  storage,
  user,
  workflows,
  repositories,
  refreshTeam,
  bringToken,
  usage,
}: {
  readonly storage: () => Promise<
    Pick<
      Storage,
      | 'linkedBots'
      | 'teamsToCheck'
      | 'listWorkflowRevisions'
      | 'loadRevisionSource'
      | 'listWorkflowValues'
      | 'listSecrets'
      | 'pendingSchedules'
      | 'clientGrants'
      | 'revokeClientGrant'
      | 'ownInvite'
      | 'replaceInvite'
    >
  >
  /** The bot's own Discord user, through its broker, which holds its token. Without a broker, none. */
  readonly user?: ((botId: string) => Promise<unknown>) | undefined
  /** The bot's workflows as the MCP tools reach them. Without them, as when workflows don't run here, none. */
  readonly workflows?: (() => Promise<DashboardWorkflows>) | undefined
  /** The GitHub repositories bots trust to deploy. Without them, as without workflows, none. */
  readonly repositories?: Omit<Repositories, 'admit'> | undefined
  /** Read the bot's team from Discord again if it's stale (`team.ts`). Without a broker, never. */
  readonly refreshTeam?: ((botId: string) => Promise<void>) | undefined
  /** Add a bot by its token, or replace its token, for someone who manages it (`token.ts`). */
  readonly bringToken?: ((person: Person, token: string) => Promise<Brought>) | undefined
  /** How much Textile is used, for its owner. Without it, nobody. */
  readonly usage?: Pick<Usage, 'serve'> | undefined
}): Dashboard => {
  /** `linked` as the dashboard shows them. A bot Discord can't be asked about still lists, by ID. */
  const describe = async (linked: ReadonlyArray<LinkedBot>) => {
    const users = await Promise.allSettled(
      linked.map(({ botId, rejectedCode }) => (rejectedCode === null ? user?.(botId) : null)),
    )
    return linked.map(({ botId, running, shards, kept, rejectedCode, role }, at): DashboardBot => {
      const answer = users[at]
      const found = answer?.status === 'fulfilled' && isBotUser(answer.value) ? answer.value : null
      return {
        id: botId,
        name: found?.username ?? null,
        avatarUrl: avatarUrl(botId, found?.avatar ?? null),
        running,
        shards,
        kept,
        refused: rejectedCode !== null,
        role,
      }
    })
  }

  /**
   * One bot: who it is, its workflows and their recent changes, its newest runs across them
   * without their logs, which only a run's own page shows, its secrets by name, and who is looking.
   */
  const bot = async (manager: WorkflowManager, managed: LinkedBot, viewer: string) => {
    const [[shown], listing, runs, secrets] = await Promise.all([
      describe([managed]),
      manager.list(managed.botId),
      manager.runs(managed.botId, { limit: RUNS_SHOWN }),
      (await storage()).listSecrets(managed.botId),
    ])
    const recent = runs.map(({ logs: _, ...run }) => run)
    return json(200, { bot: shown, workflows: listing, runs: recent, secrets, viewer })
  }

  /**
   * One workflow's page: its kept revisions, its newest runs, its pending schedules, and who is
   * looking, so the page can say "you".
   */
  const workflow = async (
    manager: WorkflowManager,
    botId: string,
    name: string,
    viewer: string,
  ) => {
    const stored = await storage()
    const [revisions, runs, pending] = await Promise.all([
      stored.listWorkflowRevisions(botId, name),
      manager.runs(botId, { name, limit: RUNS_SHOWN }),
      stored.pendingSchedules(botId, SCHEDULES_SHOWN, name),
    ])
    if (revisions.length === 0) return notFound()
    return json(200, { revisions, runs, schedules: pending.soonest, viewer })
  }

  /** One revision with its source, never its bundle, which only runs need. */
  const revision = async (botId: string, name: string, n: string) => {
    const number = Number(n)
    if (!/^[1-9]\d*$/.test(n) || !Number.isSafeInteger(number)) return notFound()
    const found = await (await storage()).loadRevisionSource(botId, name, number)
    if (found === undefined) return notFound()
    return json(200, { revision: { ...found, commands: found.commands.map(commandLabel) } })
  }

  /** A page of the workflow's stored values, after the key `after` names. */
  const values = async (botId: string, name: string, after: string | null) =>
    json(200, await (await storage()).listWorkflowValues(botId, name, after, VALUES_PER_PAGE))

  /** The bot's database queried as `userId`: 200 with the answer, or 422 with why it was refused. */
  const query = async (botId: string, userId: string, asked: Omit<DatabaseQuery, 'botId'>) => {
    const result = await (await workflowsOf()).query(botId, userId, asked)
    return 'answer' in result ? json(200, result.answer) : json(422, { error: result.refused })
  }

  /** `database`: its tables and how each was made. `database/tables/<name>?offset=`: a page of rows. */
  const database = async (url: URL, rest: ReadonlyArray<string>, botId: string, userId: string) => {
    if (rest.length === 1) return tables(botId, userId)
    const [, section, table] = rest
    if (section !== 'tables' || table === undefined || rest.length !== 3) return notFound()
    const offset = Number(url.searchParams.get('offset') ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0) return invalid('invalid_offset')
    return rows(botId, userId, table, offset)
  }

  /** The rows a read returned, or the response that says why there are none. */
  const readRows = async (botId: string, userId: string, sql: string) => {
    const result = await (await workflowsOf()).query(botId, userId, { sql })
    if ('refused' in result) return json(422, { error: result.refused })
    // A read the classifier takes for a write, as a name holding `;` makes it, answers a preview.
    if (!result.answer.ran) return json(422, { error: UNBROWSABLE })
    return result.answer.statements[0]?.rows ?? []
  }

  /**
   * The tables, read a query's worth of rows at a time, since one answer shows at most 100, up to
   * `CATALOG_PAGES` pages; `more` says the database has tables past those.
   */
  const tables = async (botId: string, userId: string) => {
    const found: Array<{ readonly name: string; readonly sql: string }> = []
    // One past the last page, to know whether any table lies beyond it.
    for (let page = 0; page <= CATALOG_PAGES; page++) {
      const listed = await readRows(
        botId,
        userId,
        `${TABLES_SQL} LIMIT ${page === CATALOG_PAGES ? 1 : CATALOG_PAGE} OFFSET ${page * CATALOG_PAGE}`,
      )
      if (listed instanceof Response) return listed
      if (page === CATALOG_PAGES) return json(200, { tables: found, more: listed.length > 0 })
      found.push(...listed.map((row) => ({ name: String(row.name), sql: String(row.sql ?? '') })))
      if (listed.length < CATALOG_PAGE) break
    }
    return json(200, { tables: found, more: false })
  }

  /** A page of `table`'s rows, and whether more follow, read one past the page to know. */
  const rows = async (botId: string, userId: string, table: string, offset: number) => {
    if (table.includes(';')) return json(422, { error: UNBROWSABLE })
    const quoted = `"${table.replaceAll('"', '""')}"`
    const page = await readRows(
      botId,
      userId,
      `SELECT * FROM ${quoted} LIMIT ${ROWS_PER_PAGE + 1} OFFSET ${offset}`,
    )
    if (page instanceof Response) return page
    return json(200, { rows: page.slice(0, ROWS_PER_PAGE), more: page.length > ROWS_PER_PAGE })
  }

  /**
   * A query from the console. Someone who may only look runs reads; a write never reaches them as a
   * preview to confirm, and a preview's token from them is refused.
   */
  const consoleQuery = async (request: Request, managed: LinkedBot, userId: string) => {
    const fields = await fieldsOf(request)
    const sql = text(fields, 'sql')
    if (sql === undefined) return invalid('invalid_sql')
    const previewToken = text(fields, 'previewToken')
    if (managed.role === 'view' && previewToken !== undefined) return viewOnly()
    const result = await (await workflowsOf()).query(managed.botId, userId, {
      sql,
      ...(previewToken === undefined ? {} : { previewToken }),
    })
    if ('refused' in result) return json(422, { error: result.refused })
    if (managed.role === 'view' && !result.answer.ran) return viewOnly()
    return json(200, result.answer)
  }

  /**
   * Bring the token in the body: the bot it's for, now linked, or why it was refused. With `bot`,
   * a token for another bot is refused first. Discord says who manages the bot, so the person needs
   * no access beforehand: a manager whose access lapsed with a reset token gets it back this way.
   */
  const tokens = async (request: Request, person: Person) => {
    if (bringToken === undefined) return notFound()
    const fields = await fieldsOf(request)
    const token = text(fields, 'token')?.trim()
    if (token === undefined || token === '') return invalid('invalid_token')
    const bot = text(fields, 'bot')
    if (bot !== undefined && botIdFromToken(token) !== bot) {
      return json(422, { error: "That token is another bot's. Paste this bot's token." })
    }
    const brought = await bringToken(person, token)
    return 'refused' in brought
      ? json(422, { error: brought.refused })
      : json(200, { botId: brought.botId })
  }

  /** `agents`: the person's connected agents. `POST agents/<id>/revoke`: revoke one of them. */
  const agents = async (writing: boolean, rest: ReadonlyArray<string>, userId: string) => {
    const [id, what] = rest
    if (!writing) {
      if (id !== undefined) return notFound()
      const connected = await (await storage()).clientGrants(userId)
      return json(200, {
        agents: connected.map(({ id, clientName, createdAt, lastUsedAt, bots }) => ({
          id,
          name: clientName,
          connectedAt: createdAt,
          lastUsedAt,
          bots,
        })),
      })
    }
    if (id === undefined || what !== 'revoke' || rest.length !== 2) return notFound()
    // Someone else's agent isn't there, as far as this person can tell.
    return (await (await storage()).revokeClientGrant(userId, id))
      ? json(200, { done: 'revoke-agent' })
      : notFound()
  }

  /** `invite`: the person's own invite link. `POST invite/replace`: stop it and make a new one. */
  const invite = async (writing: boolean, rest: ReadonlyArray<string>, userId: string) => {
    const stored = await storage()
    if (!writing && rest.length === 0) return json(200, await stored.ownInvite(userId))
    if (!writing || rest[0] !== 'replace' || rest.length !== 1) return notFound()
    await stored.replaceInvite(userId)
    return json(200, { done: 'replace-invite' })
  }

  /** `repositories/trust`: trust the repository in the body. `repositories/<id>/remove`: stop. */
  const changeRepositories = async (
    request: Request,
    rest: ReadonlyArray<string>,
    { botId, role }: LinkedBot,
    userId: string,
  ) => {
    if (repositories === undefined) return notFound()
    if (role === 'view') return viewOnly()
    const [, what, how] = rest
    if (what !== undefined && how === 'remove' && rest.length === 3) {
      return (await repositories.remove(botId, userId, what))
        ? json(200, { done: 'untrust-repository' })
        : notFound()
    }
    if (what !== 'trust' || rest.length !== 2) return notFound()
    const fields = await fieldsOf(request)
    const limit = limitIn(fields)
    if (limit === undefined) return invalid('invalid_limit')
    const refused =
      (await (await workflowsOf()).unknownIn(limit.grants)) ??
      (await repositories.trust(botId, userId, {
        repository: text(fields, 'repository') ?? '',
        branch: text(fields, 'branch') ?? '',
        workflow: text(fields, 'workflow') ?? '',
        limit,
      }))
    return refused === undefined
      ? json(200, { done: 'trust-repository' })
      : json(422, { error: refused })
  }

  /** A change to a managed bot, `rest` its path after `bots/<bot>/`. */
  const write = async (
    request: Request,
    rest: ReadonlyArray<string>,
    managed: LinkedBot,
    userId: string,
  ) => {
    if (rest[0] === 'database') {
      return rest[1] === 'query' && rest.length === 2
        ? consoleQuery(request, managed, userId)
        : notFound()
    }
    if (rest[0] === 'repositories') return changeRepositories(request, rest, managed, userId)
    const change = changeOf(rest, await fieldsOf(request))
    if (change === undefined) return notFound()
    if (change instanceof Response) return change
    if (managed.role === 'view') return viewOnly()
    const answer = await (await workflowsOf()).change(managed.botId, userId, change)
    return 'refused' in answer
      ? json(422, { error: answer.refused })
      : json(200, { done: change.kind, warnings: answer.warnings })
  }

  /** A read of a managed bot, `rest` its path after `bots/<bot>/`. */
  const read = async (
    url: URL,
    rest: ReadonlyArray<string>,
    managed: LinkedBot,
    userId: string,
  ) => {
    const [section, name, more, n] = rest
    const id = managed.botId
    if (section === 'database') return database(url, rest, id, userId)
    if (section === 'repositories' && rest.length === 1 && repositories !== undefined) {
      return json(200, { repositories: await repositories.list(id), viewer: userId })
    }
    if (section !== 'workflows') return notFound()
    const { manager } = await workflowsOf()
    if (name === undefined) return bot(manager, managed, userId)
    if (more === undefined) return workflow(manager, id, name, userId)
    if (more === 'values' && rest.length === 3)
      return values(id, name, url.searchParams.get('after'))
    if (more === 'revisions' && n !== undefined && rest.length === 4) return revision(id, name, n)
    return notFound()
  }

  const workflowsOf = () => {
    if (workflows === undefined) throw new Error('The dashboard reached workflows where none run.')
    return workflows()
  }

  return {
    serve: async (request, person) => {
      const userId = person.id
      const writing = request.method === 'POST'
      if (!writing && request.method !== 'GET') return json(405, { error: 'method_not_allowed' })
      const url = new URL(request.url)
      const path = segmentsOf(url.pathname)
      if (path === undefined) return notFound()
      if (path[0] === 'agents') return agents(writing, path.slice(1), userId)
      if (path[0] === 'invite') return invite(writing, path.slice(1), userId)
      if (path[0] === 'usage' && path.length === 1 && !writing && usage !== undefined) {
        return usage.serve(userId)
      }
      const [root, botId, ...rest] = path
      if (root === 'tokens' && writing && rest.length === 0 && botId === undefined) {
        return tokens(request, person)
      }
      if (root !== 'bots') return notFound()
      const stored = await storage()
      // Teams are read again first when stale: about one bot, its own, so whoever left it is
      // turned away; listing, a moment's worth of those that may name the person.
      const now = Date.now()
      if (refreshTeam !== undefined) {
        await (botId === undefined
          ? refreshTeamsOf(stored, refreshTeam, userId)
          : refreshTeam(botId))
      }
      // A team not confirmed lately, as when Discord stops answering its token, grants nothing.
      const linked = await stored.linkedBots(userId, now - TEAM_FRESH_MS)
      if (botId === undefined && !writing) return json(200, { bots: await describe(linked) })
      // Someone who doesn't manage the bot learns nothing about it, not even that it exists.
      const managed = linked.find((bot) => bot.botId === botId)
      if (managed === undefined || workflows === undefined) return notFound()
      return writing ? write(request, rest, managed, userId) : read(url, rest, managed, userId)
    },
  }
}
