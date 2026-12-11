/**
 * Each bot's D1 database: created through Cloudflare's API the first time one of its workflows
 * declares it, bound as `DB` to that bot's user Workers, and queried by agents with
 * `discord_database_query`. See "Bindings" in apps/docs/research/workers-for-platforms.md.
 */
import { createHash } from 'node:crypto'
import {
  DATABASE_PREVIEW_TTL_MS,
  DATABASE_REFUSED,
  DATABASE_ROWS_SHOWN,
  type DatabaseAnswer,
  type DatabaseQuery,
  type DatabaseStatement,
  paramsRefusal,
  readsOnly,
} from '@textile/isolate/cloud'
import type { Storage } from '@textile/storage'
import { API } from './deploy.ts'

/** Beside storage, the bot hosts, and Discord, as every Textile store is. */
const LOCATION = 'enam'

export interface DatabaseEnv {
  readonly CLOUDFLARE_ACCOUNT_ID: string
  /** The dispatch namespace's name, which each bot's database is named after. */
  readonly DISPATCH_NAMESPACE: string
  /** An account token with D1 Edit, which creates and queries bots' databases. */
  readonly CLOUDFLARE_D1_TOKEN?: string
}

/** The preview tokens of a bot's database writes, which its `Bot` object keeps (apps/broker). */
export interface DatabasePreviews {
  preview(
    binding: string,
    ttlMs: number,
  ): Promise<{ readonly token: string; readonly expiresAt: number }>
  /** Spends `token`, resolving undefined when it was issued for `binding`, or why not. */
  redeem(token: string, binding: string): Promise<string | undefined>
}

/** A query the agent can fix: a bad statement, or a spent or mismatched preview token. */
export class Refused extends Error {
  override name = 'Refused'
}

/** Bot `botId`'s database name, such as `textile-staging-bot-<bot ID>`. */
export const databaseName = (env: DatabaseEnv, botId: string) =>
  `${env.DISPATCH_NAMESPACE}-bot-${botId}`

interface Answer<A> {
  readonly success?: boolean
  readonly result?: A
  readonly errors?: ReadonlyArray<{ readonly message?: string }>
}

/** Call D1's API, resolving its result, or rejecting with Cloudflare's errors. */
const d1 = async <A>(env: DatabaseEnv, path: string, init: RequestInit = {}): Promise<A> => {
  if (env.CLOUDFLARE_D1_TOKEN === undefined || env.CLOUDFLARE_D1_TOKEN === '') {
    throw new Error("The dispatch Worker has no CLOUDFLARE_D1_TOKEN, so it can't reach D1.")
  }
  const response = await fetch(`${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.CLOUDFLARE_D1_TOKEN}`,
      'content-type': 'application/json',
    },
  })
  const answer = (await response.json().catch(() => ({}))) as Answer<A>
  if (response.ok && answer.success === true && answer.result !== undefined) return answer.result
  const reasons = (answer.errors ?? []).map(({ message }) => message).join('; ')
  // D1 answers 400 for SQL it can't run, which is the agent's to fix.
  const Failure = response.status === 400 ? Refused : Error
  throw new Failure(`D1 answered HTTP ${response.status}: ${reasons}`)
}

/** The ID of the database named `name`, or undefined. */
const findDatabase = async (env: DatabaseEnv, name: string) =>
  (
    await d1<ReadonlyArray<{ readonly uuid: string; readonly name: string }>>(
      env,
      `?name=${encodeURIComponent(name)}`,
    )
  ).find((database) => database.name === name)?.uuid

/**
 * The bot's database ID, creating the database first if the bot has none. Concurrent callers
 * end on one database: Cloudflare refuses a second of the same name, and storage keeps the ID
 * recorded first.
 */
export const ensureDatabase = async (env: DatabaseEnv, storage: Storage, botId: string) => {
  const stored = await storage.botDatabase(botId)
  if (stored !== undefined) return stored
  const name = databaseName(env, botId)
  const created = await d1<{ readonly uuid: string }>(env, '', {
    method: 'POST',
    body: JSON.stringify({ name, primary_location_hint: LOCATION }),
  }).catch(async (error: unknown) => {
    const existing = await findDatabase(env, name)
    if (existing === undefined) throw error
    return { uuid: existing }
  })
  return storage.recordBotDatabase(botId, created.uuid)
}

interface D1Result {
  readonly results?: ReadonlyArray<Record<string, unknown>>
  readonly meta?: {
    readonly rows_read?: number
    readonly rows_written?: number
    readonly duration?: number
    readonly size_after?: number
    readonly changed_db?: boolean
  }
}

const statement = ({ results = [], meta = {} }: D1Result): DatabaseStatement => ({
  rows: results.slice(0, DATABASE_ROWS_SHOWN),
  rowCount: results.length,
  rowsRead: meta.rows_read ?? 0,
  rowsWritten: meta.rows_written ?? 0,
  durationMs: meta.duration ?? 0,
  sizeAfter: meta.size_after ?? null,
  changedDb: meta.changed_db ?? false,
})

/** What a preview token stands for: the exact SQL and parameters, as a digest. */
const bindingOf = (sql: string, params: ReadonlyArray<string>) =>
  createHash('sha256')
    .update(JSON.stringify([sql, params]))
    .digest('hex')

/**
 * Run an agent's query against the bot's database. A read runs at once. A write without a token
 * is previewed, and with its preview's token runs, creating the database first if the bot has
 * none. Rejects with `Refused` for what the agent can fix.
 */
export const query = async (
  env: DatabaseEnv,
  storage: Storage,
  previews: DatabasePreviews,
  { botId, sql, params = [], previewToken }: DatabaseQuery,
): Promise<DatabaseAnswer> => {
  const refused = paramsRefusal(params)
  if (refused !== undefined) throw new Refused(refused)
  const run = async (database: string) => ({
    ran: true as const,
    statements: (
      await d1<ReadonlyArray<D1Result>>(env, `/${database}/query`, {
        method: 'POST',
        body: JSON.stringify({ sql, params }),
      })
    ).map(statement),
  })
  if (readsOnly(sql)) {
    const database = await storage.botDatabase(botId)
    if (database === undefined) {
      throw new Refused(
        'The bot has no database yet. Write to it first, or enable a workflow published with `database: true`.',
      )
    }
    return run(database)
  }
  const binding = bindingOf(sql, params)
  if (previewToken === undefined) {
    const { token, expiresAt } = await previews.preview(binding, DATABASE_PREVIEW_TTL_MS)
    return {
      ran: false,
      sql,
      params,
      database: (await storage.botDatabase(botId)) === undefined ? null : databaseName(env, botId),
      previewToken: token,
      expiresAt: new Date(expiresAt).toISOString(),
    }
  }
  const refusal = await previews.redeem(previewToken, binding)
  if (refusal !== undefined) throw new Refused(refusal)
  return run(await ensureDatabase(env, storage, botId))
}

/** Answer a query bot hosts posted, with a refusal's reason for the agent. */
export const answerQuery = async (answering: Promise<DatabaseAnswer>): Promise<Response> => {
  try {
    return Response.json(await answering)
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return Response.json({ error: error.message }, { status: DATABASE_REFUSED })
  }
}
