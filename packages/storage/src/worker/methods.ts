import type {
  ActivityFile,
  BotOnline,
  BotRanAs,
  BotRequest,
  BotRole,
  BotsInServers,
  ChangeLogEntry,
  ChangeSource,
  CheckIn,
  ClientGrant,
  CommandName,
  DeclaredCommand,
  DeclaredSettings,
  DueSchedule,
  EnabledRevision,
  Fence,
  Lease,
  LinkedBot,
  NewClientGrant,
  OnlineBot,
  PublishWorkflow,
  RecordedWorkflowRun,
  RegisteredCommand,
  Renewal,
  RepositoryToken,
  RevisionSummary,
  ScheduledWorkflow,
  SealedEnvelopes,
  SealedSecret,
  SecretSummary,
  StoredBot,
  StoredRepository,
  TeamMember,
  TokenBringer,
  UnsealedRevision,
  VoiceOptOutChange,
  VoiceOptOutScope,
  WorkflowCommands,
  WorkflowRevision,
  WorkflowRun,
  WorkflowRunQuery,
  WorkflowSchedule,
  WorkflowSummary,
} from '../index.ts'
import {
  REPOSITORIES_KEPT,
  REVISIONS_KEPT,
  repositoryOf,
  shardLease,
  shardOfGuild,
} from '../index.ts'
import { decode, encode } from '../wire.ts'
import { accessMethods } from './access.ts'
import type { D1Database, DurableObjectNamespace } from './cloudflare.ts'
import type { State } from './state.ts'

export interface Env {
  readonly DB: D1Database
  readonly STATE: DurableObjectNamespace
  readonly STORAGE_SECRET: string
}

type StateMethods = State['methods']

/** The one State object, placed in eastern North America beside the bot hosts and D1. */
export const state = (env: Env) =>
  env.STATE.get(env.STATE.idFromName('state'), { locationHint: 'enam' })

const call =
  (env: Env) =>
  async <Method extends keyof StateMethods>(
    method: Method,
    ...args: Parameters<StateMethods[Method]>
  ) => {
    const response = await state(env).fetch('https://state/rpc', {
      method: 'POST',
      body: encode({ method, args }),
    })
    const { result } = decode(await response.text()) as {
      result: Awaited<ReturnType<StateMethods[Method]>>
    }
    return result
  }

/**
 * How long a link to a token that isn't stored, and who brought it, are kept: room for a bot host to
 * check and store a replacement token, while bad tokens' rows don't pile up.
 */
const UNSTORED_LINK_MS = 24 * 60 * 60 * 1000
/** How often a repeated call refreshes its link's time, so most calls write nothing. */
const LINK_REFRESH_MS = 60 * 60 * 1000
/** How often a client grant's use is written, so most requests write nothing. */
const GRANT_USE_MS = 60 * 1000
/**
 * How long an unused client grant lasts: a day past the 30 its refresh token does
 * (`REFRESH_SECONDS` in packages/login), after which nothing it issued works anymore.
 */
const GRANT_IDLE_MS = 31 * 24 * 60 * 60 * 1000

/** A bot has enabled workflows. */
const WORKING = `EXISTS (
  SELECT 1 FROM workflows w WHERE w.bot_id = bots.id AND w.enabled_revision IS NOT NULL
)`
/** A bot's enabled workflows keep it online, or a person does. */
const HELD = `(bots.kept_online OR ${WORKING})`
/** Discord's close codes for refused intents: invalid (4013), or privileged and not allowed (4014). */
const INTENT_REFUSALS = '4013, 4014'
/** Every enabled workflow's intents, OR-ed together a bit at a time, since SQLite has no bit_or. */
const INTENTS = `coalesce((
  WITH RECURSIVE bits(v) AS (SELECT 1 UNION ALL SELECT v * 2 FROM bits WHERE v < 1073741824)
  SELECT sum(bit) FROM (
    SELECT max(r.intents & bits.v) AS bit FROM bits
    JOIN workflows w ON w.bot_id = bots.id AND w.enabled_revision IS NOT NULL
    JOIN workflow_revisions r ON r.workflow_id = w.id AND r.revision = w.enabled_revision
    GROUP BY bits.v
  )
), 0)`
const BOT_COLUMNS = `bots.*, ${HELD} AS held, ${INTENTS} AS intents`

interface BotRow {
  id: string
  sealed_token: string
  shard_count: number | null
  gateway_url: string | null
  online_until: number | null
  rejected_code: number | null
  presence: string | null
  token_mark: string | null
  kept_online: number
  held: number
  intents: number
}

const online = (
  row: Pick<BotRow, 'shard_count' | 'gateway_url' | 'online_until'>,
): BotOnline | undefined =>
  row.shard_count === null || row.gateway_url === null || row.online_until === null
    ? undefined
    : { shardCount: row.shard_count, gatewayUrl: row.gateway_url, until: row.online_until }

const ONLINE_BOTS = `SELECT ${BOT_COLUMNS} FROM bots WHERE online_until IS NOT NULL`
/** The bots in `ONLINE_BOTS`' rows, without their sessions, which the State object holds. */
const onlineBots = (rows: ReadonlyArray<BotRow>): ReadonlyArray<Omit<OnlineBot, 'sessions'>> =>
  rows.flatMap((row) => {
    const bot = online(row)
    if (bot === undefined) return []
    return [
      {
        botId: row.id,
        sealedToken: row.sealed_token,
        intents: row.intents,
        held: row.held === 1,
        presence: row.presence,
        ...bot,
      },
    ]
  })
/**
 * How long a check-in waits for D1. A host hears that its leases were extended only once it's
 * answered, and gives them up 10 seconds after the last time it heard.
 */
const CHECK_IN_READ_MS = 3_000

/** A revision's columns but its source and commands, which `enabledRevisions` leaves out with the bundle. */
const ENABLED_COLUMNS = `w.id AS workflow_id, w.bot_id, w.name, r.revision, r.packages, r.grants,
  r.events, r.intents, r.route, r.schedules, r.secrets, r.database, r.activity, r.seal,
  r.published_by, r.published_at, r.from_commit`
const REVISION_COLUMNS = `${ENABLED_COLUMNS}, r.source, r.commands`
/** Whether the repository bound at `at`, in lower case, may enable a `workflows` row (`mayEnable`). */
const mayEnableBy = (at: string) => `CASE WHEN enabled_revision IS NULL THEN deployed_by IS ${at}
  ELSE EXISTS (SELECT 1 FROM workflow_revisions ran WHERE ran.workflow_id = workflows.id
    AND ran.revision = workflows.enabled_revision
    AND lower(substr(ran.from_commit, 1, length(${at}) + 1)) = ${at} || '@') END`
/** The commands that revision `?1` of a `workflows` row shares with the bot's other enabled workflows. */
const COMMANDS_TAKEN = `SELECT 1 FROM workflow_revisions mine, json_each(mine.commands) wanted,
  workflows other, workflow_revisions r, json_each(r.commands) theirs
  WHERE mine.workflow_id = workflows.id AND mine.revision = ?1
  AND other.bot_id = workflows.bot_id AND other.id <> workflows.id
  AND r.workflow_id = other.id AND r.revision = other.enabled_revision
  AND json_extract(theirs.value, '$.type') = json_extract(wanted.value, '$.type')
  AND json_extract(theirs.value, '$.name') = json_extract(wanted.value, '$.name')`
/** Each enabled workflow `w` with the revision `r` it runs, where that declares features. */
const DECLARING_SETTINGS = `workflows w
  JOIN workflow_revisions r ON r.workflow_id = w.id AND r.revision = w.enabled_revision
    AND r.settings <> '[]'`
/** The name of the agent that published revision `r`, when its client grant was recorded. */
const PUBLISHED_CLIENT = `(
  SELECT client_name FROM client_grants WHERE id = r.published_grant
) AS client`

interface EnabledRow {
  workflow_id: string
  bot_id: string
  name: string
  revision: number
  packages: string
  grants: string
  events: string
  intents: number
  route: number
  schedules: string
  secrets: string
  database: number
  activity: number
  seal: string | null
  published_by: string
  published_at: number
  from_commit: string | null
}

interface RevisionRow extends EnabledRow {
  source: string
  commands: string
}

const revision = (row: EnabledRow): EnabledRevision => ({
  workflowId: row.workflow_id,
  botId: row.bot_id,
  name: row.name,
  revision: row.revision,
  packages: JSON.parse(row.packages),
  grants: JSON.parse(row.grants),
  events: JSON.parse(row.events),
  intents: row.intents,
  route: row.route === 1,
  schedules: JSON.parse(row.schedules),
  secrets: JSON.parse(row.secrets),
  database: row.database === 1,
  activity: row.activity === 1,
  seal: row.seal,
  publishedBy: row.published_by,
  publishedAt: new Date(row.published_at),
  commit: row.from_commit,
})

/** A D1 row holds at most 2 MB, and a JavaScript character is at most 3 UTF-8 bytes. */
const PART_CHARS = 600_000

/** A bundle, or Activity files as JSON, in pieces that each fit a D1 row, never splitting a surrogate pair. */
const parts = (text: string): ReadonlyArray<string> => {
  const pieces: string[] = []
  let start = 0
  do {
    let end = Math.min(start + PART_CHARS, text.length)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
    pieces.push(text.slice(start, end))
    start = end
  } while (start < text.length)
  return pieces
}

const bytes = (text: string) => new TextEncoder().encode(text).length

/**
 * Deletes bot `?1`'s workflow `?2`'s revisions past its newest `?3`, but never its enabled one,
 * with their bundles and Activity files, by their foreign keys. Only that workflow's rows are
 * read: the workflow once by its unique name, then its old revisions by the primary key's range.
 */
export const PRUNE = `DELETE FROM workflow_revisions
  WHERE workflow_id = (SELECT id FROM workflows WHERE bot_id = ?1 AND name = ?2)
  AND revision <= (SELECT latest_revision - ?3 FROM workflows WHERE bot_id = ?1 AND name = ?2)
  AND revision IS NOT (SELECT enabled_revision FROM workflows WHERE bot_id = ?1 AND name = ?2)`

interface ScheduleRow {
  id: string
  workflow_id: string
  handler: string
  payload: string
  cron: string | null
  due_at: number
}

/**
 * Enabled workflows' schedules due by `?1`, of the bots in `?2`, a JSON array, or of every bot
 * when it is null.
 */
const DUE = `FROM workflow_schedules s JOIN workflows w ON w.id = s.workflow_id
  WHERE s.due_at <= ?1 AND w.enabled_revision IS NOT NULL
  AND (?2 IS NULL OR w.bot_id IN (SELECT value FROM json_each(?2)))`

const schedule = (row: ScheduleRow): WorkflowSchedule => ({
  id: row.id,
  workflowId: row.workflow_id,
  handler: row.handler,
  payload: row.payload,
  cron: row.cron,
  dueAt: new Date(row.due_at),
})

/**
 * Every storage operation the Worker serves, by name. D1 holds bots, workflows, and opt-outs;
 * the State object holds leases and sessions. An operation that changes both changes D1 first,
 * then the sessions it ends.
 */
export const methods = (env: Env) => {
  const { DB: db } = env
  const inState = call(env)
  const changed = async (statement: Promise<{ meta: { changes: number } }>) =>
    (await statement).meta.changes > 0
  /**
   * Tell every bot host the bot changed, so it catches up now rather than on its next pass, and
   * whether which revisions of its workflows run changed too.
   */
  const announce = (botId: string, workflows = false) => inState('announceBot', botId, workflows)
  /** Has a bot host bring the bot online on its stored token, if it is held, offline and unrefused. */
  const requestHeld = (botId: string) =>
    db
      .prepare(
        `INSERT INTO bot_requests (bot_id, handoff) SELECT id, NULL FROM bots
         WHERE id = ? AND online_until IS NULL AND rejected_code IS NULL AND ${HELD}
         ON CONFLICT (bot_id) DO UPDATE SET taken_until = 0`,
      )
      .bind(botId)
  /**
   * A statement recording that an agent used the bot, only onto the person's own grant, and nothing
   * once it's recorded.
   */
  const recordGrantUse = (grantId: string, userId: string, botId: string) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO client_grant_bots (grant_id, bot_id)
         SELECT id, ? FROM client_grants WHERE id = ? AND user_id = ?`,
      )
      .bind(botId, grantId, userId)
  /**
   * What follows a change to a bot's workflows in its batch, after the `change` it records: its
   * intents, and whether they hold it online, may differ. Intents Discord refused may try again,
   * once the change landed; an offline bot its workflows hold waits for a bot host to bring it
   * online on its stored token.
   */
  const workflowsChanged = (botId: string) => [
    db
      .prepare(
        `UPDATE bots SET rejected_code = NULL
         WHERE changes() > 0 AND id = ? AND rejected_code IN (${INTENT_REFUSALS})`,
      )
      .bind(botId),
    requestHeld(botId),
  ]
  /** Whether `statement` changed the bot, announcing it when it did. */
  const announced = async (botId: string, statement: Promise<{ meta: { changes: number } }>) => {
    if (!(await changed(statement))) return false
    await announce(botId)
    return true
  }
  /**
   * A statement recording `change`. In a batch, `afterWrite` records it only when the statement
   * before it changed a row. A change to the whole bot is stored with an empty workflow name.
   */
  const change = (
    botId: string,
    {
      workflowName,
      action,
      revision,
      subject,
      actorId,
      via,
      commit = null,
    }: Omit<ChangeLogEntry, 'at' | 'commit'> & { readonly commit?: string | null },
    afterWrite = true,
  ) =>
    db
      .prepare(
        `INSERT INTO workflow_changes
         (bot_id, workflow_name, action, revision, subject, actor_id, via, from_commit, at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? ${afterWrite ? 'WHERE changes() > 0' : ''}`,
      )
      .bind(botId, workflowName ?? '', action, revision, subject, actorId, via, commit, Date.now())
  const prune = (botId: string, name: string) => db.prepare(PRUNE).bind(botId, name, REVISIONS_KEPT)
  /**
   * A revision with its bundle put back together, or null when it has no parts. One bundle is at
   * most the 10 MiB publish limit, well under D1's 50 MB result limit, so one query reads it.
   */
  const withBundle = async (row: RevisionRow): Promise<WorkflowRevision> => {
    const { results } = await db
      .prepare(
        'SELECT data FROM workflow_bundle_parts WHERE workflow_id = ? AND revision = ? ORDER BY part',
      )
      .bind(row.workflow_id, row.revision)
      .all<{ data: string }>()
    const bundle = results.length === 0 ? null : results.map(({ data }) => data).join('')
    return { ...revision(row), source: row.source, commands: JSON.parse(row.commands), bundle }
  }

  /** Cancel one of a workflow's schedules, resolving its handler, or undefined when none is pending. */
  const takeSchedule = async (workflowId: string, id: string) => {
    const cancelled = await db
      .prepare('DELETE FROM workflow_schedules WHERE id = ? AND workflow_id = ? RETURNING handler')
      .bind(id, workflowId)
      .first<{ handler: string }>()
    return cancelled?.handler
  }

  return {
    // A bot host from before tokens had marks stores none.
    storeSealedToken: async (
      botId: string,
      sealedToken: string,
      tokenMark: string | null = null,
    ) => {
      const through = await inState('lastSessionSave')
      await db.batch([
        // A token other than the stored one, brought by someone, is their token change.
        db
          .prepare(
            `INSERT INTO workflow_changes (bot_id, workflow_name, action, actor_id, via, at)
             SELECT bot_id, '', 'set-token', actor_id, via, ?3 FROM pending_token_changes
             WHERE bot_id = ?1 AND token_mark = ?2
             AND NOT EXISTS (SELECT 1 FROM bots WHERE id = ?1 AND token_mark = ?2)`,
          )
          .bind(botId, tokenMark, Date.now()),
        db
          .prepare(
            `INSERT INTO bots (id, sealed_token, token_mark) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE
             SET sealed_token = excluded.sealed_token, token_mark = excluded.token_mark,
             shard_count = NULL, gateway_url = NULL, online_until = NULL, presence = NULL,
             rejected_code = NULL`,
          )
          .bind(botId, sealedToken, tokenMark),
        // Done with this token; another still on its way keeps who brought it.
        db
          .prepare('DELETE FROM pending_token_changes WHERE bot_id = ? AND token_mark = ?')
          .bind(botId, tokenMark),
      ])
      await inState('deleteSessions', botId, through)
      await announce(botId)
    },
    useBot: async (
      botId: string,
      tokenMark: string,
      handoff: string,
      until: number,
      verified = false,
      by?: TokenBringer,
    ) => {
      const stored = await db
        .prepare('SELECT online_until, rejected_code FROM bots WHERE id = ? AND token_mark = ?')
        .bind(botId, tokenMark)
        .first<{ online_until: number | null; rejected_code: number | null }>()
      // Discord refused this token; only a new one brings the bot back.
      if (stored?.rejected_code != null) return false
      // A token that isn't the stored one: if a bot host checks it with Discord and stores it, here
      // or after a call it was forwarded, it's a token change by whoever brought it first.
      if (stored === null && by !== undefined) {
        const now = Date.now()
        await db.batch([
          // Tokens no bot host stored in time, as ones Discord refused, are forgotten here.
          db
            .prepare('DELETE FROM pending_token_changes WHERE brought_at < ?')
            .bind(now - UNSTORED_LINK_MS),
          db
            .prepare(
              `INSERT INTO pending_token_changes (bot_id, token_mark, actor_id, via, brought_at)
               VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
            )
            .bind(botId, tokenMark, by.actorId, by.via, now),
        ])
      }
      const kept =
        stored?.online_until != null &&
        (await changed(
          db
            .prepare(
              `UPDATE bots SET online_until = max(online_until, ?)
               WHERE id = ? AND token_mark = ? AND online_until IS NOT NULL`,
            )
            .bind(until, botId, tokenMark)
            .run(),
        ))
      if (kept) return false
      // A newer request replaces a waiting one, unless only the waiting one was checked with Discord.
      const queued = await changed(
        db
          .prepare(
            `INSERT INTO bot_requests (bot_id, handoff, verified) VALUES (?1, ?2, ?3)
             ON CONFLICT (bot_id) DO UPDATE
             SET handoff = excluded.handoff, verified = excluded.verified, taken_until = 0
             WHERE excluded.verified OR NOT bot_requests.verified`,
          )
          .bind(botId, handoff, verified ? 1 : 0)
          .run(),
      )
      if (queued) await announce(botId)
      return queued
    },
    takeBotRequests: async (lease?: {
      readonly now: number
      readonly until: number
    }): Promise<ReadonlyArray<BotRequest>> => {
      const taking =
        lease === undefined
          ? // Bot hosts from before leases never finish a request, so theirs is gone once taken.
            db
              .prepare(
                'DELETE FROM bot_requests WHERE taken_until <= ? RETURNING bot_id, handoff, by_agent',
              )
              .bind(Date.now())
          : db
              .prepare(
                `UPDATE bot_requests SET taken_until = ? WHERE taken_until <= ?
                 RETURNING bot_id, handoff, by_agent`,
              )
              .bind(lease.until, lease.now)
      const { results } = await taking.all<{
        bot_id: string
        handoff: string | null
        by_agent: number
      }>()
      return results.map(({ bot_id, handoff, by_agent }) => ({
        botId: bot_id,
        handoff,
        ...(by_agent === 1 && { byAgent: true }),
      }))
    },
    finishBotRequest: async ({ botId, handoff }: BotRequest, until: number) => {
      // One changed since it was taken, or taken again, says something this host hasn't done. Two
      // hosts can have the same `until`, but no two handoffs are the same.
      await db
        .prepare('DELETE FROM bot_requests WHERE bot_id = ? AND taken_until = ? AND handoff IS ?')
        .bind(botId, until, handoff)
        .run()
    },
    markToken: async (botId: string, sealedToken: string, tokenMark: string) => {
      await db
        .prepare(
          'UPDATE bots SET token_mark = ? WHERE id = ? AND sealed_token = ? AND token_mark IS NULL',
        )
        .bind(tokenMark, botId, sealedToken)
        .run()
    },
    resealToken: async (botId: string, from: string, to: string) => {
      await db
        .prepare('UPDATE bots SET sealed_token = ? WHERE id = ? AND sealed_token = ?')
        .bind(to, botId, from)
        .run()
    },
    loadBot: async (botId: string): Promise<StoredBot | undefined> => {
      const row = await db
        .prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE id = ?`)
        .bind(botId)
        .first<BotRow>()
      if (row === null) return undefined
      return {
        sealedToken: row.sealed_token,
        intents: row.intents,
        held: row.held === 1,
        presence: row.presence,
        rejectedCode: row.rejected_code,
        online: online(row),
        tokenMark: row.token_mark,
      }
    },
    linkBot: async (userId: string, botId: string, tokenMark: string, grantId?: string) => {
      const now = Date.now()
      if (typeof grantId === 'string') await recordGrantUse(grantId, userId, botId).run()
      // A repeat refreshes its time once an hour, so a token still being retried keeps its grace.
      const linked = await changed(
        db
          .prepare(
            `INSERT INTO bot_links (user_id, bot_id, token_mark, linked_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, bot_id, token_mark) DO UPDATE SET linked_at = excluded.linked_at
             WHERE linked_at < ?`,
          )
          .bind(userId, botId, tokenMark, now, now - LINK_REFRESH_MS)
          .run(),
      )
      if (!linked) return
      // A new or refreshed link drops the person's marks for the bot that went a day unstored,
      // keeping the stored token's, which their link stands on, and any a bot host may still be
      // checking, which it stores once Discord accepts it.
      await db
        .prepare(
          `DELETE FROM bot_links WHERE user_id = ? AND bot_id = ? AND linked_at < ?
           AND token_mark IS NOT (SELECT token_mark FROM bots WHERE id = ?)`,
        )
        .bind(userId, botId, now - UNSTORED_LINK_MS, botId)
        .run()
    },
    // The bots go in with the grant, in one row nothing updates later, so answering a consent
    // again with other bots changes nothing.
    createClientGrant: async ({ id, userId, clientId, clientName, bots = [] }: NewClientGrant) => {
      await db
        .prepare(
          `INSERT INTO client_grants (id, user_id, client_id, client_name, created_at, bots)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .bind(id, userId, clientId, clientName, Date.now(), JSON.stringify(bots))
        .run()
    },
    grantedBots: async (id: string, userId: string): Promise<ReadonlyArray<string>> => {
      const grant = await db
        .prepare(
          'SELECT bots FROM client_grants WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
        )
        .bind(id, userId)
        .first<{ bots: string }>()
      return grant === null ? [] : JSON.parse(grant.bots)
    },
    useGrantedBot: async (id: string, userId: string, botId: string, until: number) => {
      const [, , woken] = await db.batch([
        recordGrantUse(id, userId, botId),
        db
          .prepare(
            `UPDATE bots SET online_until = max(online_until, ?)
             WHERE id = ? AND online_until IS NOT NULL`,
          )
          .bind(until, botId),
        // Added to a request already waiting, which may carry a newer token or lapse if it was only held.
        db
          .prepare(
            `INSERT INTO bot_requests (bot_id, handoff, by_agent) SELECT id, NULL, 1 FROM bots
             WHERE id = ? AND online_until IS NULL AND rejected_code IS NULL
             ON CONFLICT (bot_id) DO UPDATE SET by_agent = 1, taken_until = 0 WHERE by_agent = 0`,
          )
          .bind(botId),
      ])
      if (woken !== undefined && woken.meta.changes > 0) await announce(botId)
    },
    useClientGrant: async (id: string, userId: string) => {
      const grant = await db
        .prepare(
          'SELECT last_used_at FROM client_grants WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
        )
        .bind(id, userId)
        .first<{ last_used_at: number | null }>()
      if (grant === null) return false
      const now = Date.now()
      const stale = now - GRANT_USE_MS
      if (grant.last_used_at === null || grant.last_used_at <= stale)
        await db
          .prepare(
            `UPDATE client_grants SET last_used_at = ?
             WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)`,
          )
          .bind(now, id, stale)
          .run()
      return true
    },
    // Central writes it each minute, so one that didn't change costs no write.
    setAllowedUsers: async (userIds: ReadonlyArray<string>) => {
      await db
        .prepare(
          `INSERT INTO allowlist (id, user_ids) VALUES (1, ?)
           ON CONFLICT (id) DO UPDATE SET user_ids = excluded.user_ids
           WHERE user_ids != excluded.user_ids`,
        )
        .bind(JSON.stringify(userIds))
        .run()
    },
    ...accessMethods(db),
    clientGrants: async (userId: string): Promise<ReadonlyArray<ClientGrant>> => {
      const { results } = await db
        .prepare(
          `SELECT id, client_name, created_at, last_used_at, (
             SELECT json_group_array(bot_id) FROM (
               SELECT value AS bot_id FROM json_each(client_grants.bots)
               UNION SELECT bot_id FROM client_grant_bots WHERE grant_id = client_grants.id
             )
           ) AS bots
           FROM client_grants WHERE user_id = ? AND revoked_at IS NULL
           AND coalesce(last_used_at, created_at) >= ?
           ORDER BY coalesce(last_used_at, created_at) DESC, id`,
        )
        .bind(userId, Date.now() - GRANT_IDLE_MS)
        .all<{
          id: string
          client_name: string
          created_at: number
          last_used_at: number | null
          bots: string
        }>()
      return results.map((row) => ({
        id: row.id,
        clientName: row.client_name,
        createdAt: new Date(row.created_at),
        lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at),
        bots: JSON.parse(row.bots),
      }))
    },
    revokeClientGrant: (userId: string, id: string) =>
      changed(
        db
          .prepare(
            `UPDATE client_grants SET revoked_at = coalesce(revoked_at, ?)
             WHERE id = ? AND user_id = ?`,
          )
          .bind(Date.now(), id, userId)
          .run(),
      ),
    trustRepository: (
      botId: string,
      {
        id,
        repository,
        seal,
      }: { readonly id: string; readonly repository: string; readonly seal: string },
    ) =>
      changed(
        db
          .prepare(
            `INSERT INTO trusted_repositories (id, bot_id, repository, seal, added_at)
             SELECT ?1, ?2, lower(?3), ?4, ?5
             WHERE (SELECT count(*) FROM trusted_repositories WHERE bot_id = ?2 AND id != ?1) < ?6
             ON CONFLICT (id) DO UPDATE SET seal = excluded.seal, added_at = excluded.added_at
             WHERE bot_id = excluded.bot_id AND repository = excluded.repository`,
          )
          .bind(id, botId, repository, seal, Date.now(), REPOSITORIES_KEPT)
          .run(),
      ),
    trustedRepositories: async (
      botId: string,
      repository: string | null,
    ): Promise<ReadonlyArray<StoredRepository>> => {
      const { results } = await db
        .prepare(
          `SELECT id, seal, added_at, repository_id, owner_id, last_used_at
           FROM trusted_repositories WHERE bot_id = ?1 AND (?2 IS NULL OR repository = lower(?2))
           ORDER BY added_at, id`,
        )
        .bind(botId, repository ?? null)
        .all<{
          id: string
          seal: string
          added_at: number
          repository_id: string | null
          owner_id: string | null
          last_used_at: number | null
        }>()
      return results.map((row) => ({
        id: row.id,
        seal: row.seal,
        addedAt: new Date(row.added_at),
        pinned:
          row.repository_id === null || row.owner_id === null
            ? null
            : { repositoryId: row.repository_id, ownerId: row.owner_id },
        lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at),
      }))
    },
    untrustRepository: (botId: string, id: string) =>
      changed(
        db
          .prepare('DELETE FROM trusted_repositories WHERE bot_id = ? AND id = ?')
          .bind(botId, id)
          .run(),
      ),
    resealRepository: async (id: string, from: string, to: string) => {
      await db
        .prepare('UPDATE trusted_repositories SET seal = ? WHERE id = ? AND seal = ?')
        .bind(to, id, from)
        .run()
    },
    // One transaction, so of two requests with one token only one is new, and of two first deploys
    // only one repository is pinned. An expired token is refused by the time that forgets used ones,
    // so none counts again once it's forgotten.
    useTrustedRepository: async (botId: string, id: string, token: RepositoryToken) => {
      const now = Date.now()
      const [, spent, used] = await db.batch([
        db.prepare('DELETE FROM used_repository_tokens WHERE expires_at < ?').bind(now),
        db
          .prepare(
            `INSERT OR IGNORE INTO used_repository_tokens (id, expires_at)
             SELECT ?1, ?2 WHERE ?2 >= ?3`,
          )
          .bind(token.id, token.expiresAt.getTime(), now),
        db
          .prepare(
            `UPDATE trusted_repositories SET repository_id = ?1, owner_id = ?2, last_used_at = ?3
             WHERE bot_id = ?4 AND id = ?5 AND coalesce(repository_id, ?1) = ?1
             AND coalesce(owner_id, ?2) = ?2 AND changes() > 0`,
          )
          .bind(token.repositoryId, token.ownerId, now, botId, id),
      ])
      if ((spent?.meta.changes ?? 0) === 0) return 'spent' as const
      return (used?.meta.changes ?? 0) > 0 ? ('used' as const) : ('untrusted' as const)
    },
    pruneClientGrants: async () => {
      await db
        .prepare(
          `DELETE FROM client_grants WHERE coalesce(last_used_at, created_at) < ? AND NOT EXISTS (
             SELECT 1 FROM workflow_revisions WHERE published_grant = client_grants.id
           )`,
        )
        .bind(Date.now() - GRANT_IDLE_MS)
        .run()
    },
    linkedBots: async (
      userId: string,
      // Absent from a central from before teams, which knows no roles and would let a Read-only
      // member change the bot, so it gets token links alone: no team read is ever that recent.
      teamSince = Number.MAX_SAFE_INTEGER,
    ): Promise<ReadonlyArray<LinkedBot>> => {
      // A link to the stored token manages; Discord's team says manage or view, while it was read
      // since `teamSince`. Of a person's roles on a bot, the strongest counts: 'manage' sorts
      // before 'view', so it's the min.
      const { results } = await db
        .prepare(
          `WITH access (bot_id, role) AS (
             SELECT bot_links.bot_id, 'manage' FROM bot_links
             JOIN bots ON bots.id = bot_links.bot_id AND bots.token_mark = bot_links.token_mark
             WHERE bot_links.user_id = ?1
             UNION ALL SELECT bot_team.bot_id, bot_team.role FROM bot_team
             JOIN bot_team_checks ON bot_team_checks.bot_id = bot_team.bot_id
             WHERE bot_team.user_id = ?1 AND bot_team_checks.checked_at >= ?2
           )
           SELECT bots.id, shard_count, gateway_url, online_until, rejected_code, kept_online,
             min(access.role) AS role
           FROM access JOIN bots ON bots.id = access.bot_id GROUP BY bots.id ORDER BY bots.id`,
        )
        .bind(userId, teamSince)
        .all<
          Pick<
            BotRow,
            'id' | 'shard_count' | 'gateway_url' | 'online_until' | 'rejected_code' | 'kept_online'
          > & { role: BotRole }
        >()
      const bots = results.map((row) => ({
        row,
        leases: Array.from({ length: online(row)?.shardCount ?? 0 }, (_, shardId) =>
          shardLease(row.id, shardId),
        ),
      }))
      const states = await inState(
        'leaseStates',
        bots.flatMap(({ leases }) => leases),
      )
      return bots.map(({ row, leases }) => ({
        botId: row.id,
        running: online(row) !== undefined,
        shards: leases.map((lease) => states[lease] ?? null),
        kept: row.kept_online === 1,
        rejectedCode: row.rejected_code,
        role: row.role,
      }))
    },
    managedBots: async (userId: string): Promise<ReadonlyArray<string>> => {
      const { results } = await db
        .prepare(
          "SELECT bot_id FROM bot_team WHERE user_id = ? AND role = 'manage' ORDER BY bot_id",
        )
        .bind(userId)
        .all<{ bot_id: string }>()
      return results.map(({ bot_id }) => bot_id)
    },
    holdBot: async (botId: string, { actorId, via }: TokenBringer) => {
      await db.batch([
        db.prepare('UPDATE bots SET kept_online = 1 WHERE id = ? AND kept_online = 0').bind(botId),
        change(botId, {
          workflowName: null,
          action: 'keep-online',
          revision: null,
          subject: null,
          actorId,
          via,
        }),
        requestHeld(botId),
      ])
      await announce(botId)
    },
    releaseBot: async (botId: string, { actorId, via }: TokenBringer) => {
      const [released] = await db.batch([
        db
          .prepare(
            `UPDATE bots SET kept_online = 0
             WHERE id = ? AND (kept_online = 1 OR online_until IS NOT NULL) AND NOT ${WORKING}`,
          )
          .bind(botId),
        change(botId, {
          workflowName: null,
          action: 'go-offline',
          revision: null,
          subject: null,
          actorId,
          via,
        }),
      ])
      return (released?.meta.changes ?? 0) > 0
    },
    setBotTeam: async (botId: string, members: ReadonlyArray<TeamMember>, checkedAt: number) => {
      await db.batch([
        db.prepare('DELETE FROM bot_team WHERE bot_id = ?').bind(botId),
        ...members.map(({ userId, role }) =>
          db
            .prepare('INSERT OR REPLACE INTO bot_team (bot_id, user_id, role) VALUES (?, ?, ?)')
            .bind(botId, userId, role),
        ),
        db
          .prepare(
            `INSERT INTO bot_team_checks (bot_id, checked_at) VALUES (?, ?)
             ON CONFLICT (bot_id) DO UPDATE SET checked_at = excluded.checked_at`,
          )
          .bind(botId, checkedAt),
      ])
    },
    teamsToCheck: async (userId: string, before: number, limit: number) => {
      // The person's own stale teams first, then hosted bots no one has tried to read the team of,
      // then every other stale team, which may name them now: a new teammate finds a bot no agent has
      // called since they joined. Each in the order last read or tried, so one that keeps failing
      // goes behind the rest.
      const { results } = await db
        .prepare(
          `SELECT bot_id FROM (
             SELECT bot_team.bot_id, 0 AS pass, max(checked_at, tried_at) AS last FROM bot_team
             JOIN bot_team_checks ON bot_team_checks.bot_id = bot_team.bot_id
             WHERE bot_team.user_id = ?1 AND bot_team_checks.checked_at < ?2
             UNION ALL SELECT bots.id, 1, 0 FROM bots
             WHERE NOT EXISTS (SELECT 1 FROM bot_team_checks WHERE bot_team_checks.bot_id = bots.id)
             UNION ALL SELECT bot_id, 2, max(checked_at, tried_at) FROM bot_team_checks
             WHERE checked_at < ?2
           ) GROUP BY bot_id ORDER BY min(pass), min(last), bot_id LIMIT ?3`,
        )
        .bind(userId, before, limit)
        .all<{ bot_id: string }>()
      return results.map(({ bot_id }) => bot_id)
    },
    tryBotTeam: async (botId: string, triedAt: number) => {
      // Only a bot storage knows gets a row, since anyone can ask about an ID they made up. One just
      // added has its team, and so its row, before a bot host has stored its token.
      await db
        .prepare(
          `INSERT INTO bot_team_checks (bot_id, checked_at, tried_at)
           SELECT bot_id, 0, ?2 FROM (
             SELECT id AS bot_id FROM bots UNION SELECT bot_id FROM bot_team_checks
           ) WHERE bot_id = ?1
           ON CONFLICT (bot_id) DO UPDATE SET tried_at = excluded.tried_at`,
        )
        .bind(botId, triedAt)
        .run()
    },
    botTeamCheckedAt: async (botId: string) => {
      const row = await db
        .prepare('SELECT checked_at FROM bot_team_checks WHERE bot_id = ?')
        .bind(botId)
        .first<{ checked_at: number }>()
      return row?.checked_at
    },
    setBotOnline: async (botId: string, sealedToken: string, bot: BotOnline, onlyHeld = false) => {
      const offline = `id = ? AND sealed_token = ? AND online_until IS NULL AND rejected_code IS NULL
        ${onlyHeld ? `AND ${HELD}` : ''}`
      const waiting = await db
        .prepare(`SELECT 1 FROM bots WHERE ${offline}`)
        .bind(botId, sealedToken)
        .first()
      if (waiting === null) return false
      // Left by a shard that wrote after the bot went offline; Discord ended it. Ended before the
      // bot comes online, sparing sessions of shards running now, so a call that loses the race to
      // bring it online never ends the winner's.
      await inState('deleteEndedSessions', botId)
      return announced(
        botId,
        db
          .prepare(
            `UPDATE bots SET shard_count = ?, gateway_url = ?, online_until = ? WHERE ${offline}`,
          )
          .bind(bot.shardCount, bot.gatewayUrl, bot.until, botId, sealedToken)
          .run(),
      )
    },
    reshardBot: (botId: string, sealedToken: string, from: number, to: Omit<BotOnline, 'until'>) =>
      announced(
        botId,
        db
          .prepare(
            `UPDATE bots SET shard_count = ?, gateway_url = ?
             WHERE id = ? AND sealed_token = ? AND shard_count = ?`,
          )
          .bind(to.shardCount, to.gatewayUrl, botId, sealedToken, from)
          .run(),
      ),
    keepBotOnline: (botId: string, until: number) =>
      changed(
        db
          .prepare('UPDATE bots SET online_until = ? WHERE id = ? AND online_until IS NOT NULL')
          .bind(until, botId)
          .run(),
      ),
    setBotPresence: (botId: string, presence: string) =>
      announced(
        botId,
        db
          .prepare('UPDATE bots SET presence = ? WHERE id = ? AND online_until IS NOT NULL')
          .bind(presence, botId)
          .run(),
      ),
    setBotOffline: async (
      botId: string,
      options: {
        readonly idleAt?: number
        readonly rejectedCode?: number
        readonly sealedToken?: string
        readonly ranAs?: BotRanAs
      } | null,
    ) => {
      const { idleAt, rejectedCode, sealedToken, ranAs } = options ?? {}
      const conditions: string[] = ['id = ?']
      const values: Array<string | number | null> = [rejectedCode || null, botId]
      if (idleAt !== undefined) {
        conditions.push(`NOT ${HELD} AND online_until <= ?`)
        values.push(idleAt)
      }
      if (sealedToken !== undefined) {
        conditions.push('sealed_token = ?')
        values.push(sealedToken)
      }
      if (ranAs?.shardCount !== undefined) {
        conditions.push('shard_count = ?')
        values.push(ranAs.shardCount)
      }
      if (ranAs?.intents !== undefined) {
        conditions.push(`${INTENTS} = ?`)
        values.push(ranAs.intents)
      }
      // Marked before the update: the bot can only come back online after it, so every session
      // saved once it does comes later and survives the cleanup below, however late that runs.
      const through = await inState('lastSessionSave')
      const ended = await changed(
        db
          .prepare(
            `UPDATE bots SET shard_count = NULL, gateway_url = NULL, online_until = NULL,
             presence = NULL, rejected_code = coalesce(?, rejected_code)
             WHERE ${conditions.join(' AND ')}`,
          )
          .bind(...values)
          .run(),
      )
      if (!ended) return false
      await inState('deleteSessions', botId, through)
      await announce(botId)
      return true
    },
    loadOnlineBots: async (): Promise<ReadonlyArray<OnlineBot>> => {
      const bots = onlineBots((await db.prepare(ONLINE_BOTS).all<BotRow>()).results)
      const sessions = await inState(
        'sessions',
        bots.map(({ botId }) => botId),
      )
      return bots.map((bot) => ({
        ...bot,
        sessions: sessions
          .filter(({ botId }) => botId === bot.botId)
          .map(({ shardId, sealedSession }) => ({ shardId, sealedSession })),
      }))
    },
    storeSealedSession: (botId: string, shardId: number, sealedSession: string, fence: Fence) =>
      inState('storeSealedSession', botId, shardId, sealedSession, fence),
    deleteSession: (botId: string, shardId: number, fence: Fence) =>
      inState('deleteSession', botId, shardId, fence),
    claimLease: (
      name: string,
      holder: string,
      now: number,
      ttlMs: number,
      hold: string | null,
    ): Promise<Lease> => inState('claimLease', name, holder, now, ttlMs, hold ?? null),
    checkIn: async (
      renewals: ReadonlyArray<Renewal>,
      now: number,
      ttlMs: number,
      prefixes: ReadonlyArray<string>,
    ): Promise<CheckIn> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const slow = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`D1 took over ${CHECK_IN_READ_MS} ms`)),
          CHECK_IN_READ_MS,
        )
      })
      const read = db.batch<BotRow>([
        db.prepare(ONLINE_BOTS),
        db
          .prepare('SELECT bot_id AS id FROM bot_requests WHERE taken_until <= ? LIMIT 1')
          .bind(now),
      ])
      const [leases, bots] = await Promise.all([
        inState('checkIn', renewals, now, ttlMs, prefixes),
        Promise.race([read, slow])
          .then(([online, requests]) => ({
            online: onlineBots(online?.results ?? []),
            requested: (requests?.results ?? []).length > 0,
          }))
          .catch((error) => ({ failed: error instanceof Error ? error.message : String(error) }))
          .finally(() => clearTimeout(timer)),
      ])
      return { ...leases, bots }
    },
    // Bot hosts from before `checkIn` call this one.
    renewLeases: (renewals: ReadonlyArray<Renewal>, now: number, ttlMs: number) =>
      inState('renewLeases', renewals, now, ttlMs),
    releaseLease: (fence: Fence) => inState('releaseLease', fence),
    releaseLeases: (holder: string) => inState('releaseLeases', holder),
    liveLeases: (prefix: string, now: number) => inState('liveLeases', prefix, now),

    publishWorkflow: async ({
      actorId,
      via,
      grantId,
      commit: from,
      botId,
      name,
      commands = [],
      settings = [],
      secrets = [],
      database = false,
      activity = [],
      ...published
    }: PublishWorkflow): Promise<WorkflowRevision> => {
      const publishedAt = Date.now()
      const commit = from ?? null
      const workflow = 'FROM workflows WHERE bot_id = ? AND name = ?'
      /** Statements storing `text` in pieces in `table`, for the revision being published. */
      const stored = (table: string, text: string) =>
        parts(text).map((data, part) =>
          db
            .prepare(
              `INSERT INTO ${table} (workflow_id, revision, part, data, bytes)
               SELECT id, latest_revision, ?, ?, ? ${workflow}`,
            )
            .bind(part, data, bytes(JSON.stringify(data)), botId, name),
        )
      // One transaction, so concurrent publishes number their revisions in turn.
      const [upserted] = await db.batch<{ id: string; latest_revision: number }>([
        db
          .prepare(
            `INSERT INTO workflows (id, bot_id, name, latest_revision, deployed_by)
             VALUES (?, ?, ?, 1, ?)
             ON CONFLICT (bot_id, name) DO UPDATE SET latest_revision = latest_revision + 1,
               deployed_by = CASE WHEN deployed_by = excluded.deployed_by THEN deployed_by END
             RETURNING id, latest_revision`,
          )
          .bind(crypto.randomUUID(), botId, name, commit === null ? null : repositoryOf(commit)),
        db
          .prepare(
            `INSERT INTO workflow_revisions (workflow_id, revision, source, packages, grants,
             events, intents, route, schedules, commands, settings, secrets, database, activity,
             published_by, published_grant, from_commit, published_at)
             SELECT id, latest_revision, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${workflow}`,
          )
          .bind(
            published.source,
            JSON.stringify(published.packages ?? []),
            JSON.stringify(published.grants),
            JSON.stringify(published.events),
            published.intents,
            published.route === true ? 1 : 0,
            JSON.stringify(published.schedules ?? []),
            JSON.stringify(commands),
            JSON.stringify(settings),
            JSON.stringify(secrets),
            database ? 1 : 0,
            activity.length > 0 ? 1 : 0,
            actorId,
            grantId ?? null,
            commit,
            publishedAt,
            botId,
            name,
          ),
        db
          .prepare(
            `INSERT INTO workflow_changes
             (bot_id, workflow_name, action, revision, actor_id, via, from_commit, at)
             SELECT bot_id, name, 'publish', latest_revision, ?, ?, ?, ? ${workflow}`,
          )
          .bind(actorId, via ?? null, commit, publishedAt, botId, name),
        ...(typeof published.bundle === 'string'
          ? stored('workflow_bundle_parts', published.bundle)
          : []),
        ...(activity.length > 0 ? stored('workflow_activity_parts', JSON.stringify(activity)) : []),
        prune(botId, name),
      ])
      const created = upserted?.results[0]
      if (created === undefined) throw new Error(`Publishing workflow ${name} stored nothing.`)
      return {
        workflowId: created.id,
        botId,
        name,
        revision: created.latest_revision,
        publishedBy: actorId,
        publishedAt: new Date(publishedAt),
        commands,
        secrets,
        database,
        activity: activity.length > 0,
        seal: null,
        commit,
        ...published,
      }
    },
    loadActivityFiles: async (workflowId: string, revision: number) => {
      const { results } = await db
        .prepare(
          'SELECT data FROM workflow_activity_parts WHERE workflow_id = ? AND revision = ? ORDER BY part',
        )
        .bind(workflowId, revision)
        .all<{ data: string }>()
      return results.length === 0
        ? []
        : (JSON.parse(results.map(({ data }) => data).join('')) as ReadonlyArray<ActivityFile>)
    },
    listWorkflows: async (botId: string): Promise<ReadonlyArray<WorkflowSummary>> => {
      const { results } = await db
        .prepare(
          `SELECT name, latest_revision, enabled_revision FROM workflows WHERE bot_id = ?
           ORDER BY name`,
        )
        .bind(botId)
        .all<{ name: string; latest_revision: number; enabled_revision: number | null }>()
      return results.map((row) => ({
        name: row.name,
        latestRevision: row.latest_revision,
        enabledRevision: row.enabled_revision,
      }))
    },
    loadWorkflowRevision: async (botId: string, name: string, number: number | null) => {
      const row = await db
        .prepare(
          `SELECT ${REVISION_COLUMNS} FROM workflow_revisions r
           JOIN workflows w ON w.id = r.workflow_id
           WHERE w.bot_id = ? AND w.name = ? AND r.revision = coalesce(?, w.latest_revision)`,
        )
        .bind(botId, name, number ?? null)
        .first<RevisionRow>()
      return row === null ? undefined : withBundle(row)
    },
    loadRevisionSource: async (botId: string, name: string, number: number) => {
      const row = await db
        .prepare(
          `SELECT ${REVISION_COLUMNS}, ${PUBLISHED_CLIENT} FROM workflow_revisions r
           JOIN workflows w ON w.id = r.workflow_id
           WHERE w.bot_id = ? AND w.name = ? AND r.revision = ?`,
        )
        .bind(botId, name, number)
        .first<RevisionRow & { client: string | null }>()
      if (row === null) return undefined
      const { source, commands, client } = row
      return { ...revision(row), source, commands: JSON.parse(commands), client }
    },
    setEnabledRevision: async (
      botId: string,
      name: string,
      enabled: number | null,
      actorId: string,
      at: Date,
      via?: ChangeSource,
      workflowId?: string,
      commit?: string,
    ) => {
      const [updated] = await db.batch([
        db
          .prepare(
            `UPDATE workflows SET enabled_revision = ?1, schedule_cursor = ?2,
               deployed_by = CASE WHEN ?1 IS NULL THEN NULL ELSE deployed_by END
             WHERE bot_id = ?3 AND name = ?4 AND (?5 IS NULL OR id = ?5) AND (?1 IS NULL OR EXISTS (
               SELECT 1 FROM workflow_revisions r WHERE r.workflow_id = workflows.id AND r.revision = ?1))
             AND (?6 IS NULL OR ${mayEnableBy('?6')}) AND NOT EXISTS (${COMMANDS_TAKEN})`,
          )
          .bind(
            enabled,
            enabled === null ? null : at.getTime(),
            botId,
            name,
            workflowId ?? null,
            commit === undefined || commit === null ? null : repositoryOf(commit),
          ),
        change(botId, {
          workflowName: name,
          action: enabled === null ? 'disable' : 'enable',
          revision: enabled,
          subject: null,
          actorId,
          via: via ?? null,
          commit: commit ?? null,
        }),
        ...workflowsChanged(botId),
        // Last, since the statements above read `changes()`. The revision that ran until now
        // loses its exemption.
        prune(botId, name),
      ])
      if ((updated?.meta.changes ?? 0) === 0) return false
      await announce(botId, true)
      return true
    },
    setDeveloped: async (botId: string, name: string, actorId: string | null) => {
      const [marked] = await db.batch([
        db
          .prepare(
            `UPDATE workflows SET developed = ?
             WHERE bot_id = ? AND name = ? AND enabled_revision IS NOT NULL`,
          )
          .bind(actorId === null ? 0 : 1, botId, name),
        ...(actorId === null
          ? []
          : [
              change(botId, {
                workflowName: name,
                action: 'develop',
                revision: null,
                subject: null,
                actorId,
                via: 'agent',
              }),
            ]),
      ])
      return (marked?.meta.changes ?? 0) > 0
    },
    mayEnable: async (workflowId: string, repository: string) =>
      (await db
        .prepare(`SELECT 1 FROM workflows WHERE id = ?1 AND ${mayEnableBy('?2')}`)
        .bind(workflowId, repository.toLowerCase())
        .first()) !== null,
    deleteWorkflow: async (botId: string, name: string, actorId: string, via?: ChangeSource) => {
      const [deleted] = await db.batch([
        db.prepare('DELETE FROM workflows WHERE bot_id = ? AND name = ?').bind(botId, name),
        change(botId, {
          workflowName: name,
          action: 'delete',
          revision: null,
          subject: null,
          actorId,
          via: via ?? null,
        }),
        ...workflowsChanged(botId),
      ])
      if ((deleted?.meta.changes ?? 0) === 0) return false
      await announce(botId, true)
      return true
    },
    enabledRevisions: async (botId: string | null): Promise<ReadonlyArray<EnabledRevision>> => {
      const { results } = await db
        .prepare(
          `SELECT ${ENABLED_COLUMNS}, w.developed FROM workflow_revisions r
           JOIN workflows w ON w.id = r.workflow_id AND w.enabled_revision = r.revision
           WHERE ?1 IS NULL OR w.bot_id = ?1 ORDER BY w.bot_id, w.name`,
        )
        .bind(botId ?? null)
        .all<EnabledRow & { developed: number }>()
      return results.map((row) => ({
        ...revision(row),
        ...(row.developed === 1 && { developed: true }),
      }))
    },
    listWorkflowRevisions: async (
      botId: string,
      name: string,
    ): Promise<ReadonlyArray<RevisionSummary>> => {
      const { results } = await db
        .prepare(
          `SELECT r.revision, r.published_by, r.published_at, r.from_commit, ${PUBLISHED_CLIENT}
           FROM workflow_revisions r
           JOIN workflows w ON w.id = r.workflow_id
           WHERE w.bot_id = ? AND w.name = ? ORDER BY r.revision DESC`,
        )
        .bind(botId, name)
        .all<{
          revision: number
          published_by: string
          published_at: number
          from_commit: string | null
          client: string | null
        }>()
      return results.map((row) => ({
        revision: row.revision,
        publishedBy: row.published_by,
        publishedAt: new Date(row.published_at),
        client: row.client,
        commit: row.from_commit,
      }))
    },
    // For callers from before `changeLog`, which know workflow changes only: they read these until
    // they're deployed anew.
    workflowChanges: async (botId: string, limit: number) => {
      const { results } = await db
        .prepare(
          `SELECT workflow_name, action, revision, actor_id, at FROM workflow_changes
           WHERE bot_id = ? AND action IN ('publish', 'enable', 'disable', 'delete')
           ORDER BY id DESC LIMIT ?`,
        )
        .bind(botId, limit)
        .all<{
          workflow_name: string
          action: string
          revision: number | null
          actor_id: string
          at: number
        }>()
      return results.map((row) => ({
        workflowName: row.workflow_name,
        action: row.action,
        revision: row.revision,
        actorId: row.actor_id,
        at: new Date(row.at),
      }))
    },
    changeLog: async (botId: string, limit: number): Promise<ReadonlyArray<ChangeLogEntry>> => {
      const { results } = await db
        .prepare(
          `SELECT workflow_name, action, revision, subject, actor_id, via, from_commit, at
           FROM workflow_changes
           WHERE bot_id = ? ORDER BY id DESC LIMIT ?`,
        )
        .bind(botId, limit)
        .all<{
          workflow_name: string
          action: ChangeLogEntry['action']
          revision: number | null
          subject: string | null
          actor_id: string
          via: ChangeSource | null
          from_commit: string | null
          at: number
        }>()
      return results.map((row) => ({
        workflowName: row.workflow_name === '' ? null : row.workflow_name,
        action: row.action,
        revision: row.revision,
        subject: row.subject,
        actorId: row.actor_id,
        via: row.via,
        commit: row.from_commit,
        at: new Date(row.at),
      }))
    },
    recordChange: async (
      botId: string,
      recorded: Omit<ChangeLogEntry, 'revision' | 'via' | 'commit' | 'at'> & {
        readonly via: ChangeSource
      },
    ) => {
      await change(botId, { ...recorded, revision: null }, false).run()
    },
    scheduledWorkflows: async (): Promise<ReadonlyArray<ScheduledWorkflow>> => {
      const { results } = await db
        .prepare(
          `SELECT w.bot_id, w.id, w.name, r.revision, r.schedules, w.schedule_cursor
           FROM workflow_revisions r
           JOIN workflows w ON w.id = r.workflow_id AND w.enabled_revision = r.revision
           WHERE json_array_length(r.schedules) > 0 AND w.schedule_cursor IS NOT NULL
           ORDER BY w.bot_id, w.name`,
        )
        .all<{
          bot_id: string
          id: string
          name: string
          revision: number
          schedules: string
          schedule_cursor: number
        }>()
      return results.map((row) => ({
        botId: row.bot_id,
        workflowId: row.id,
        name: row.name,
        revision: row.revision,
        schedules: JSON.parse(row.schedules),
        cursor: new Date(row.schedule_cursor),
      }))
    },
    advanceScheduleCursor: (
      { workflowId, revision }: Pick<ScheduledWorkflow, 'workflowId' | 'revision'>,
      from: Date,
      to: Date,
    ) =>
      changed(
        db
          .prepare(
            `UPDATE workflows SET schedule_cursor = ?
             WHERE id = ? AND enabled_revision = ? AND schedule_cursor = ?`,
          )
          .bind(to.getTime(), workflowId, revision, from.getTime())
          .run(),
      ),
    addSchedule: async (
      { workflowId, handler, payload, cron, dueAt }: Omit<WorkflowSchedule, 'id'>,
      maxPending: number,
    ) => {
      const id = crypto.randomUUID()
      // One statement, so concurrent schedules of one bot can't pass its limit together.
      const added = await changed(
        db
          .prepare(
            `INSERT INTO workflow_schedules (id, workflow_id, handler, payload, cron, due_at, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE (
               SELECT count(*) FROM workflow_schedules s JOIN workflows w ON w.id = s.workflow_id
               WHERE w.bot_id = (SELECT bot_id FROM workflows WHERE id = ?2)
             ) < ?8`,
          )
          .bind(id, workflowId, handler, payload, cron, dueAt.getTime(), Date.now(), maxPending)
          .run(),
      ).catch((error: unknown) => {
        if (String(error).includes('FOREIGN KEY'))
          throw new Error(`Workflow ${workflowId} no longer exists.`)
        throw error
      })
      return added ? id : undefined
    },
    cancelSchedule: async (workflowId: string, id: string) =>
      (await takeSchedule(workflowId, id)) !== undefined,
    takeSchedule,
    dueScheduleBots: async (now: Date): Promise<ReadonlyArray<string>> => {
      const { results } = await db
        .prepare(`SELECT DISTINCT w.bot_id ${DUE}`)
        .bind(now.getTime(), null)
        .all<{ bot_id: string }>()
      return results.map((row) => row.bot_id)
    },
    dueSchedules: async (
      now: Date,
      limit: number,
      // Left out by a caller, or null as JSON carries it.
      botIds?: ReadonlyArray<string> | null,
    ): Promise<ReadonlyArray<DueSchedule>> => {
      const { results } = await db
        .prepare(
          // Every bot's soonest, then every bot's second, so no bot's backlog holds up another's.
          `SELECT * FROM (
             SELECT s.*, w.bot_id, w.name, w.enabled_revision,
               row_number() OVER (PARTITION BY w.bot_id ORDER BY s.due_at) AS turn ${DUE}
           ) ORDER BY turn, due_at LIMIT ?3`,
        )
        .bind(now.getTime(), botIds == null ? null : JSON.stringify(botIds), limit)
        .all<ScheduleRow & { bot_id: string; name: string; enabled_revision: number }>()
      return results.map((row) => ({
        ...schedule(row),
        botId: row.bot_id,
        name: row.name,
        revision: row.enabled_revision,
      }))
    },
    claimSchedule: (
      { id, dueAt, revision }: Pick<DueSchedule, 'id' | 'dueAt' | 'revision'>,
      next: Date | null,
    ) => {
      // Only while its workflow still runs the revision it was read with, so a disable between
      // the read and the claim leaves it pending.
      const claimable = `id = ?1 AND due_at = ?2 AND EXISTS (
        SELECT 1 FROM workflows w WHERE w.id = workflow_id AND w.enabled_revision = ?3)`
      return changed(
        (next === null
          ? db.prepare(`DELETE FROM workflow_schedules WHERE ${claimable}`)
          : db.prepare(`UPDATE workflow_schedules SET due_at = ?4 WHERE ${claimable}`)
        )
          .bind(id, dueAt.getTime(), revision, ...(next === null ? [] : [next.getTime()]))
          .run(),
      )
    },
    pendingSchedules: async (botId: string, limit: number, name?: string) => {
      const from = `FROM workflow_schedules s JOIN workflows w ON w.id = s.workflow_id
        WHERE w.bot_id = ?1 AND (?2 IS NULL OR w.name = ?2)`
      const [counted, listed] = await db.batch<
        { total: number } & Omit<ScheduleRow, 'payload' | 'workflow_id'> & {
            name: string
            payload_bytes: number
          }
      >([
        db.prepare(`SELECT count(*) AS total ${from}`).bind(botId, name ?? null),
        db
          .prepare(
            `SELECT s.id, s.handler, s.cron, s.due_at, length(CAST(s.payload AS BLOB)) AS payload_bytes,
             w.name ${from} ORDER BY s.due_at LIMIT ?3`,
          )
          .bind(botId, name ?? null, limit),
      ])
      return {
        total: counted?.results[0]?.total ?? 0,
        soonest: (listed?.results ?? []).map((row) => ({
          id: row.id,
          workflowName: row.name,
          handler: row.handler,
          cron: row.cron,
          dueAt: new Date(row.due_at),
          payloadBytes: row.payload_bytes,
        })),
      }
    },

    workflowIdOf: async (botId: string, name: string) => {
      const row = await db
        .prepare('SELECT id FROM workflows WHERE bot_id = ? AND name = ?')
        .bind(botId, name)
        .first<{ id: string }>()
      return row?.id
    },
    listWorkflowValues: async (
      botId: string,
      name: string,
      after: string | null,
      limit: number,
    ) => {
      const { results } = await db
        .prepare(
          `SELECT kv.key, kv.value FROM workflow_kv kv JOIN workflows w ON w.id = kv.workflow_id
           WHERE w.bot_id = ? AND w.name = ? AND (? IS NULL OR kv.key > ?)
           ORDER BY kv.key LIMIT ?`,
        )
        .bind(botId, name, after, after, limit + 1)
        .all<{ key: string; value: string }>()
      return { values: results.slice(0, limit), more: results.length > limit }
    },
    botsWithSettingsIn: async (servers: ReadonlyArray<string>): Promise<BotsInServers> => {
      const { results } = await db
        .prepare(
          `SELECT DISTINCT bots.id, bots.shard_count
           FROM ${DECLARING_SETTINGS} JOIN bots ON bots.id = w.bot_id
           WHERE bots.rejected_code IS NULL ORDER BY bots.id`,
        )
        .all<Pick<BotRow, 'id' | 'shard_count'>>()
      // The shards that would hear those servers. A bot not online yet has none to ask about.
      const bots = results.flatMap(({ id, shard_count: count }) => {
        if (count === null) return []
        const shards = new Set(servers.map((server) => shardOfGuild(server, count)))
        return [{ botId: id, leases: [...shards].map((shardId) => shardLease(id, shardId)) }]
      })
      const leases = bots.flatMap((bot) => bot.leases)
      const found = leases.length === 0 ? {} : await inState('serversByShard', servers, leases)
      return {
        bots: bots.flatMap(({ botId, leases }) => {
          const present = leases.flatMap((lease) => found[lease] ?? [])
          return present.length === 0 ? [] : [{ botId, servers: present }]
        }),
        incomplete:
          bots.length < results.length || leases.some((lease) => found[lease] === undefined),
      }
    },
    declaredCommands: async (botId: string): Promise<ReadonlyArray<WorkflowCommands>> => {
      const { results } = await db
        .prepare(
          `SELECT w.name, r.commands FROM workflows w
           JOIN workflow_revisions r ON r.workflow_id = w.id AND r.revision = w.enabled_revision
           WHERE w.bot_id = ? AND r.commands <> '[]' ORDER BY w.name`,
        )
        .bind(botId)
        .all<{ name: string; commands: string }>()
      return results.map(({ name, commands }) => ({
        workflowName: name,
        commands: JSON.parse(commands),
      }))
    },
    registeredCommands: async (botId: string): Promise<ReadonlyArray<RegisteredCommand>> => {
      const { results } = await db
        .prepare(
          `SELECT type, name, id, command, first_asked AS firstAsked, last_asked AS lastAsked
           FROM registered_commands WHERE bot_id = ? ORDER BY type, name`,
        )
        .bind(botId)
        .all<Omit<RegisteredCommand, 'command'> & { command: string | null }>()
      return results.map((row) => ({
        ...row,
        command: row.command === null ? null : JSON.parse(row.command),
      }))
    },
    changeRegisteredCommand: async (
      botId: string,
      { type, name }: CommandName,
      askedAt: number | null,
    ) => {
      await db
        .prepare(
          `INSERT INTO registered_commands (bot_id, type, name, first_asked, last_asked)
           VALUES (?1, ?2, ?3, ?4, ?4)
           ON CONFLICT (bot_id, type, name) DO UPDATE SET command = NULL,
             first_asked = coalesce(first_asked, ?4), last_asked = coalesce(?4, last_asked)`,
        )
        .bind(botId, type, name, askedAt)
        .run()
    },
    storeRegisteredCommand: async (botId: string, id: string, command: DeclaredCommand) => {
      // Replaces the row of its name, and the row of its ID.
      await db
        .prepare(
          `INSERT OR REPLACE INTO registered_commands (bot_id, type, name, id, command)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(botId, command.type, command.name, id, JSON.stringify(command))
        .run()
    },
    deleteRegisteredCommand: async (botId: string, { type, name }: CommandName) => {
      await db
        .prepare('DELETE FROM registered_commands WHERE bot_id = ? AND type = ? AND name = ?')
        .bind(botId, type, name)
        .run()
    },
    declaredSettings: async (botId: string): Promise<ReadonlyArray<DeclaredSettings>> => {
      const { results } = await db
        .prepare(
          `SELECT w.id, w.name, r.settings FROM ${DECLARING_SETTINGS}
           WHERE w.bot_id = ? ORDER BY w.name`,
        )
        .bind(botId)
        .all<{ id: string; name: string; settings: string }>()
      return results.map(({ id, name, settings }) => ({
        workflowId: id,
        workflowName: name,
        features: JSON.parse(settings),
      }))
    },
    loadWorkflowValue: async (workflowId: string, key: string) => {
      const row = await db
        .prepare('SELECT value FROM workflow_kv WHERE workflow_id = ? AND key = ?')
        .bind(workflowId, key)
        .first<{ value: string }>()
      return row?.value
    },
    storeWorkflowValue: async (
      workflowId: string,
      key: string,
      value: string,
      limitBytes: number,
    ) => {
      const others = `SELECT coalesce(sum(length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))), 0)
        FROM workflow_kv WHERE workflow_id = ?1 AND key <> ?2`
      const own = bytes(key) + bytes(value)
      // One transaction, so concurrent writes to a workflow each see the others' bytes.
      const [counted, stored] = await db
        .batch<{ bytes: number }>([
          db.prepare(others.replace('FROM', 'AS bytes FROM')).bind(workflowId, key),
          db
            .prepare(
              `INSERT INTO workflow_kv (workflow_id, key, value) SELECT ?1, ?2, ?3
               WHERE (${others}) + ?4 <= ?5
               ON CONFLICT (workflow_id, key) DO UPDATE SET value = excluded.value`,
            )
            .bind(workflowId, key, value, own, limitBytes),
        ])
        .catch((error: unknown) => {
          if (String(error).includes('FOREIGN KEY'))
            throw new Error(`Workflow ${workflowId} no longer exists.`)
          throw error
        })
      return {
        stored: (stored?.meta.changes ?? 0) > 0,
        bytes: (counted?.results[0]?.bytes ?? 0) + own,
      }
    },
    deleteWorkflowValue: (workflowId: string, key: string) =>
      changed(
        db
          .prepare('DELETE FROM workflow_kv WHERE workflow_id = ? AND key = ?')
          .bind(workflowId, key)
          .run(),
      ),
    recordWorkflowRun: async (run: WorkflowRun, keep: number) => {
      await db.batch([
        db
          .prepare(
            `INSERT INTO workflow_runs (workflow_id, revision, event, outcome, error, logs,
             received_at, finished_at, local) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            run.workflowId,
            run.revision,
            run.event,
            run.outcome,
            run.error,
            JSON.stringify(run.logs),
            run.receivedAt.getTime(),
            run.finishedAt.getTime(),
            run.local === true ? 1 : 0,
          ),
        // The run ranked `keep + 1`, newest first, and every older one go.
        db
          .prepare(
            `DELETE FROM workflow_runs WHERE workflow_id = ?1 AND id <= (
               SELECT id FROM workflow_runs WHERE workflow_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2
             )`,
          )
          .bind(run.workflowId, keep),
      ])
    },
    workflowRuns: async (
      botId: string,
      { name, failed, since, limit }: WorkflowRunQuery,
    ): Promise<ReadonlyArray<RecordedWorkflowRun>> => {
      const { results } = await db
        .prepare(
          `SELECT r.id, w.name, r.revision, r.event, r.outcome, r.error, r.logs, r.received_at,
           r.finished_at, r.local FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
           WHERE w.bot_id = ?1 AND (?2 IS NULL OR w.name = ?2)
           AND (?3 = 0 OR r.outcome <> 'completed') AND r.finished_at >= ?4
           ORDER BY r.id DESC LIMIT ?5`,
        )
        .bind(botId, name ?? null, failed ? 1 : 0, since.getTime(), limit)
        .all<{
          id: number
          name: string
          revision: number
          event: string
          outcome: WorkflowRun['outcome']
          error: string | null
          logs: string
          received_at: number
          finished_at: number
          local: number
        }>()
      return results.map((row) => ({
        id: row.id,
        workflowName: row.name,
        revision: row.revision,
        event: row.event,
        outcome: row.outcome,
        error: row.error,
        logs: JSON.parse(row.logs),
        receivedAt: new Date(row.received_at),
        finishedAt: new Date(row.finished_at),
        ...(row.local === 1 && { local: true }),
      }))
    },
    pruneWorkflowRuns: async (before: Date) =>
      (
        await db
          .prepare('DELETE FROM workflow_runs WHERE finished_at < ?')
          .bind(before.getTime())
          .run()
      ).meta.changes,

    storeSealedSecret: async (botId: string, name: string, sealedValue: string) => {
      await db
        .prepare(
          `INSERT INTO workflow_secrets (bot_id, name, sealed_value, set_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (bot_id, name) DO UPDATE
           SET sealed_value = excluded.sealed_value, set_at = excluded.set_at`,
        )
        .bind(botId, name, sealedValue, Date.now())
        .run()
    },
    deleteSecret: (botId: string, name: string) =>
      changed(
        db
          .prepare('DELETE FROM workflow_secrets WHERE bot_id = ? AND name = ?')
          .bind(botId, name)
          .run(),
      ),
    listSecrets: async (botId: string): Promise<ReadonlyArray<SecretSummary>> => {
      const { results } = await db
        .prepare('SELECT name, set_at FROM workflow_secrets WHERE bot_id = ? ORDER BY name')
        .bind(botId)
        .all<{ name: string; set_at: number }>()
      return results.map((row) => ({ name: row.name, setAt: new Date(row.set_at) }))
    },
    resealSecret: async (botId: string, name: string, from: string, to: string) => {
      await db
        .prepare(
          'UPDATE workflow_secrets SET sealed_value = ? WHERE bot_id = ? AND name = ? AND sealed_value = ?',
        )
        .bind(to, botId, name, from)
        .run()
    },
    sealRevision: (workflowId: string, number: number, from: string | null, to: string) =>
      changed(
        db
          .prepare(
            'UPDATE workflow_revisions SET seal = ? WHERE workflow_id = ? AND revision = ? AND seal IS ?',
          )
          .bind(to, workflowId, number, from)
          .run(),
      ),
    unsealedRevisions: async (): Promise<ReadonlyArray<UnsealedRevision>> => {
      const { results } = await db
        .prepare(
          `SELECT w.bot_id, w.id, w.name, r.revision, r.published_by, r.published_at,
             r.revision IS w.enabled_revision AS enabled
           FROM workflow_revisions r JOIN workflows w ON w.id = r.workflow_id
           WHERE r.seal IS NULL ORDER BY w.bot_id, w.name, r.revision`,
        )
        .all<{
          bot_id: string
          id: string
          name: string
          revision: number
          published_by: string
          published_at: number
          enabled: number
        }>()
      return results.map((row) => ({
        botId: row.bot_id,
        workflowId: row.id,
        name: row.name,
        revision: row.revision,
        publishedBy: row.published_by,
        publishedAt: new Date(row.published_at),
        enabled: row.enabled === 1,
      }))
    },
    envelopesSealedAs: async (prefix: string): Promise<SealedEnvelopes> => {
      // substr, not LIKE, so no character of the prefix is a wildcard.
      const [tokens, secrets, revisions, repositories] = await db.batch<Record<string, string>>([
        db
          .prepare('SELECT id, sealed_token FROM bots WHERE substr(sealed_token, 1, ?) = ?')
          .bind(prefix.length, prefix),
        db
          .prepare(
            'SELECT bot_id, name, sealed_value FROM workflow_secrets WHERE substr(sealed_value, 1, ?) = ?',
          )
          .bind(prefix.length, prefix),
        db
          .prepare(
            `SELECT w.bot_id, w.id, r.revision, r.seal FROM workflow_revisions r
             JOIN workflows w ON w.id = r.workflow_id WHERE substr(r.seal, 1, ?) = ?`,
          )
          .bind(prefix.length, prefix),
        db
          .prepare('SELECT bot_id, id, seal FROM trusted_repositories WHERE substr(seal, 1, ?) = ?')
          .bind(prefix.length, prefix),
      ])
      return {
        repositories: (repositories?.results ?? []).map((row) => ({
          botId: String(row.bot_id),
          id: String(row.id),
          seal: String(row.seal),
        })),
        revisions: (revisions?.results ?? []).map((row) => ({
          botId: String(row.bot_id),
          workflowId: String(row.id),
          revision: Number(row.revision),
          seal: String(row.seal),
        })),
        tokens: (tokens?.results ?? []).map((row) => ({
          botId: String(row.id),
          sealedToken: String(row.sealed_token),
        })),
        secrets: (secrets?.results ?? []).map((row) => ({
          botId: String(row.bot_id),
          name: String(row.name),
          sealedValue: String(row.sealed_value),
        })),
      }
    },
    loadSealedSecrets: async (
      botId: string,
      names: ReadonlyArray<string>,
    ): Promise<ReadonlyArray<SealedSecret>> => {
      const { results } = await db
        .prepare(
          `SELECT name, sealed_value FROM workflow_secrets
           WHERE bot_id = ? AND name IN (SELECT value FROM json_each(?))`,
        )
        .bind(botId, JSON.stringify(names))
        .all<{ name: string; sealed_value: string }>()
      return results.map((row) => ({ name: row.name, sealedValue: row.sealed_value }))
    },
    botDatabase: async (botId: string) =>
      (
        await db
          .prepare('SELECT database_id FROM bot_databases WHERE bot_id = ?')
          .bind(botId)
          .first<{ database_id: string }>()
      )?.database_id,
    recordBotDatabase: async (botId: string, databaseId: string) => {
      const [, recorded] = await db.batch<{ database_id: string }>([
        db
          .prepare(
            `INSERT INTO bot_databases (bot_id, database_id, created_at) VALUES (?, ?, ?)
             ON CONFLICT (bot_id) DO NOTHING`,
          )
          .bind(botId, databaseId, Date.now()),
        db.prepare('SELECT database_id FROM bot_databases WHERE bot_id = ?').bind(botId),
      ])
      const stored = recorded?.results[0]?.database_id
      if (stored === undefined) throw new Error(`Bot ${botId}'s database was not recorded.`)
      return stored
    },

    setVoiceOptOut: async (
      scope: VoiceOptOutScope,
      userId: string,
      optedOut: boolean,
      optOutId: string,
    ) => {
      const global = 'everywhere' in scope
      const row = global
        ? { table: 'voice_global_opt_outs', match: 'user_id = ?', values: [userId] }
        : {
            table: 'voice_opt_outs',
            match: 'bot_id = ? AND guild_id = ? AND user_id = ?',
            values: [scope.botId, scope.guildId, userId],
          }
      const announce = (optedOut: boolean) =>
        inState('announceVoiceOptOut', { scope, userId, optedOut } satisfies VoiceOptOutChange)
      const columns = global ? 'user_id' : 'bot_id, guild_id, user_id'
      // Hosts drop the person before an opt-out is stored, so a failed write leaves them relaying
      // fewer people, never more, and again once it is stored. Then every change has them look the
      // person up, so they end on what storage holds whatever order overlapping changes arrive in,
      // and a retry reaches a host that missed it.
      if (optedOut) await announce(true)
      const [, held] = await db.batch([
        optedOut
          ? db
              .prepare(
                `INSERT INTO ${row.table} (${columns}, click_id)
                 VALUES (${row.values.map(() => '?').join(', ')}, CAST(? AS INTEGER))
                 ON CONFLICT DO UPDATE SET click_id = excluded.click_id
                 WHERE excluded.click_id > coalesce(click_id, 0)`,
              )
              .bind(...row.values, optOutId)
          : db
              .prepare(
                `DELETE FROM ${row.table} WHERE ${row.match} AND click_id = CAST(? AS INTEGER)`,
              )
              .bind(...row.values, optOutId),
        db.prepare(`SELECT 1 FROM ${row.table} WHERE ${row.match}`).bind(...row.values),
      ])
      if (optedOut) await announce(true)
      await announce(false)
      return (held?.results.length === 1) === optedOut
    },
    voiceOptedOut: async (botId: string, guildId: string, userId: string) =>
      (await db
        .prepare(
          `SELECT 1 FROM voice_global_opt_outs WHERE user_id = ?1 UNION ALL
           SELECT 1 FROM voice_opt_outs WHERE bot_id = ?2 AND guild_id = ?3 AND user_id = ?1
           LIMIT 1`,
        )
        .bind(userId, botId, guildId)
        .first()) !== null,
  }
}

export type Methods = ReturnType<typeof methods>
