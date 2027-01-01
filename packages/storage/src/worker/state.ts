import type { BotChange, Fence, Lease, Renewal, ShardState, VoiceOptOutChange } from '../index.ts'
import {
  ANSWERS_PARAM,
  type Call,
  decode,
  encode,
  FEED_PATH,
  type ServersAnswer,
  type ServersQuestion,
  type ShardServers,
} from '../wire.ts'
import type { DurableObjectState, SqlStorage } from './cloudflare.ts'

const OPT_OUT_LISTENERS = 'opt-outs'
const BOT_LISTENERS = 'bots'
/** Bot hosts that answer questions. One from before they were asked would misread them. */
const ANSWERERS = 'answers'
/** How long a question waits for a host that doesn't answer. */
const ANSWER_WAIT_MS = 2_000

/**
 * Shard leases and Gateway sessions, in the one Durable Object every bot host shares, so each
 * claim, renewal, and fenced write runs alone. Its methods never await, so none interleave, but for
 * `serversByShard`, which touches nothing stored.
 *
 * Each claim that takes a lease, rather than extending the same holder's live hold, gets a new
 * `hold`. A session write lands only under the hold it was made for: a holder that lost a lease and
 * took it back cannot overwrite what the holder in between stored.
 *
 * It also relays voice opt-out changes, and which bots changed, to every bot host listening on a
 * WebSocket, and asks them there which servers their bots are in.
 */
export class State {
  private readonly sql: SqlStorage
  /** Takes each host's answer to the questions still waiting, by question. */
  private readonly questions = new Map<string, (shards: ShardServers) => void>()

  constructor(private readonly ctx: DurableObjectState) {
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS leases (
      name TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      hold TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      state TEXT
    )`)
    // A table made before leases carried what their holder last saw gets the column.
    const leaseColumns = this.sql.exec<{ name: string }>('PRAGMA table_info(leases)').toArray()
    if (!leaseColumns.some(({ name }) => name === 'state'))
      this.sql.exec('ALTER TABLE leases ADD COLUMN state TEXT')
    this.sql.exec(`CREATE TABLE IF NOT EXISTS shard_sessions (
      bot_id TEXT NOT NULL,
      shard_id INTEGER NOT NULL,
      sealed_session TEXT NOT NULL,
      lease TEXT NOT NULL,
      hold TEXT NOT NULL,
      saved INTEGER NOT NULL,
      PRIMARY KEY (bot_id, shard_id)
    )`)
    // A table made before saves were numbered gets the column; its sessions count as save 0, so
    // the next offline or token change ends them.
    const columns = this.sql.exec<{ name: string }>('PRAGMA table_info(shard_sessions)').toArray()
    if (!columns.some(({ name }) => name === 'saved'))
      this.sql.exec('ALTER TABLE shard_sessions ADD COLUMN saved INTEGER NOT NULL DEFAULT 0')
    // Numbers session saves in order, never reusing one, unlike rowids.
    this.sql.exec('CREATE TABLE IF NOT EXISTS session_saves (n INTEGER NOT NULL)')
    this.sql.exec(
      'INSERT INTO session_saves (n) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM session_saves)',
    )
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') === 'websocket') {
      const { 0: client, 1: server } = new WebSocketPair()
      // A host from before the feed carried bot changes listens on the opt-outs path, and would
      // misread one.
      const { pathname, searchParams } = new URL(request.url)
      this.ctx.acceptWebSocket(server, [
        OPT_OUT_LISTENERS,
        ...(pathname === FEED_PATH ? [BOT_LISTENERS] : []),
        ...(searchParams.has(ANSWERS_PARAM) ? [ANSWERERS] : []),
      ])
      return new Response(null, { status: 101, webSocket: client } as ResponseInit)
    }
    const { method, args } = decode(await request.text()) as Call
    const run = this.methods[method as keyof State['methods']] as (...args: unknown[]) => unknown
    return new Response(encode({ result: await run(...args) }))
  }

  /** Called by workerd with a host's answer; the runtime itself answers its `ping`s. */
  webSocketMessage(_socket: WebSocket, message: string | ArrayBuffer) {
    const { question, shards } = JSON.parse(String(message)) as ServersAnswer
    this.questions.get(question)?.(shards)
  }

  webSocketClose(socket: WebSocket, code: number, reason: string) {
    socket.close(code, reason)
  }

  private holds = ({ lease, hold }: Pick<Fence, 'lease' | 'hold'>) =>
    this.sql.exec('SELECT 1 FROM leases WHERE name = ? AND hold = ?', lease, hold).toArray()
      .length > 0

  /**
   * Whether a session write may land. One ending a session its holder made under an earlier hold
   * lands only over that session, or none: not over one another holder saved since.
   */
  private admits = (botId: string, shardId: number, fence: Fence) => {
    if (!this.holds(fence)) return false
    if (fence.madeUnder === undefined || fence.madeUnder === fence.hold) return true
    const [stored] = this.sql
      .exec<{ hold: string }>(
        'SELECT hold FROM shard_sessions WHERE bot_id = ? AND shard_id = ?',
        botId,
        shardId,
      )
      .toArray()
    return stored === undefined || stored.hold === fence.madeUnder
  }

  readonly methods = {
    claimLease: (
      name: string,
      holder: string,
      now: number,
      ttlMs: number,
      hold: string | null,
    ): Lease => {
      const [current] = this.sql
        .exec<{ holder: string; hold: string; expires_at: number; state: string | null }>(
          'SELECT holder, hold, expires_at, state FROM leases WHERE name = ?',
          name,
        )
        .toArray()
      const live = current !== undefined && current.expires_at > now
      if (live && current.holder !== holder)
        return { holder: current.holder, hold: current.hold, expiresAt: current.expires_at }
      const extended = live && current.hold === hold
      const kept = extended ? current.hold : crypto.randomUUID()
      // A holder's own claims only move its expiry forward: one that started earlier and arrives
      // later would otherwise hand the lease out while the holder still relies on it.
      const expiresAt = live ? Math.max(current.expires_at, now + ttlMs) : now + ttlMs
      this.sql.exec(
        'INSERT OR REPLACE INTO leases (name, holder, hold, expires_at, state) VALUES (?, ?, ?, ?, ?)',
        name,
        holder,
        kept,
        expiresAt,
        extended ? current.state : null,
      )
      return { holder, hold: kept, expiresAt }
    },
    renewLeases: (renewals: ReadonlyArray<Renewal>, now: number, ttlMs: number) =>
      renewals.flatMap(({ lease, hold, state = null }) =>
        this.sql
          .exec<{ name: string }>(
            `UPDATE leases SET expires_at = max(expires_at, ?), state = ?
             WHERE name = ? AND hold = ? AND expires_at > ? RETURNING name`,
            now + ttlMs,
            state,
            lease,
            hold,
            now,
          )
          .toArray()
          .map(({ name }) => name),
      ),
    releaseLease: ({ lease, hold }: Fence) => {
      this.sql.exec('DELETE FROM leases WHERE name = ? AND hold = ?', lease, hold)
    },
    releaseLeases: (holder: string) => {
      this.sql.exec('DELETE FROM leases WHERE holder = ?', holder)
    },
    liveLeases: (prefix: string, now: number) =>
      this.sql
        .exec<{ name: string }>(
          'SELECT name FROM leases WHERE substr(name, 1, ?) = ? AND expires_at > ? ORDER BY name',
          prefix.length,
          prefix,
          now,
        )
        .toArray()
        .map(({ name }) => name),
    /** Both of the above, so a bot host's pass makes one request here. */
    checkIn: (
      renewals: ReadonlyArray<Renewal>,
      now: number,
      ttlMs: number,
      prefixes: ReadonlyArray<string>,
    ): { renewed: string[]; live: string[] } => ({
      renewed: this.methods.renewLeases(renewals, now, ttlMs),
      live: prefixes.flatMap((prefix) => this.methods.liveLeases(prefix, now)),
    }),
    /** What the holders of the live leases among `names` last saw, by lease name. */
    leaseStates: (names: ReadonlyArray<string>): Record<string, ShardState> =>
      Object.fromEntries(
        this.sql
          .exec<{ name: string; state: ShardState }>(
            `SELECT name, state FROM leases
             WHERE name IN (SELECT value FROM json_each(?)) AND expires_at > ? AND state IS NOT NULL`,
            JSON.stringify(names),
            Date.now(),
          )
          .toArray()
          .map(({ name, state }) => [name, state]),
      ),
    storeSealedSession: (botId: string, shardId: number, sealedSession: string, fence: Fence) => {
      if (!this.admits(botId, shardId, fence)) return
      const [save] = this.sql
        .exec<{ n: number }>('UPDATE session_saves SET n = n + 1 RETURNING n')
        .toArray()
      this.sql.exec(
        `INSERT OR REPLACE INTO shard_sessions (bot_id, shard_id, sealed_session, lease, hold, saved)
         VALUES (?, ?, ?, ?, ?, ?)`,
        botId,
        shardId,
        sealedSession,
        fence.lease,
        fence.hold,
        save?.n ?? 0,
      )
    },
    /** The last session save so far, for `deleteSessions` to end only what came before it. */
    lastSessionSave: () =>
      this.sql.exec<{ n: number }>('SELECT n FROM session_saves').toArray()[0]?.n ?? 0,
    deleteSession: (botId: string, shardId: number, fence: Fence) => {
      if (!this.admits(botId, shardId, fence)) return
      this.sql.exec('DELETE FROM shard_sessions WHERE bot_id = ? AND shard_id = ?', botId, shardId)
    },
    /**
     * End the sessions of a bot that went offline or changed token, saved up to `through`, the
     * last save before that change began. A session the bot saved once back online survives.
     */
    deleteSessions: (botId: string, through: number) => {
      this.sql.exec('DELETE FROM shard_sessions WHERE bot_id = ? AND saved <= ?', botId, through)
    },
    /** End a bot's sessions but those saved under a live hold of their lease: a running shard's. */
    deleteEndedSessions: (botId: string) => {
      this.sql.exec(
        `DELETE FROM shard_sessions WHERE bot_id = ? AND NOT EXISTS (
           SELECT 1 FROM leases WHERE name = shard_sessions.lease AND hold = shard_sessions.hold
             AND expires_at > ?)`,
        botId,
        Date.now(),
      )
    },
    sessions: (botIds: ReadonlyArray<string>) =>
      this.sql
        .exec<{ bot_id: string; shard_id: number; sealed_session: string }>(
          `SELECT bot_id, shard_id, sealed_session FROM shard_sessions
           WHERE bot_id IN (SELECT value FROM json_each(?)) ORDER BY bot_id, shard_id`,
          JSON.stringify(botIds),
        )
        .toArray()
        .map((row) => ({
          botId: row.bot_id,
          shardId: row.shard_id,
          sealedSession: row.sealed_session,
        })),
    /**
     * Which of `servers` the bot of each shard is in, by shard lease, as the hosts running the
     * shards say, once they have for all of `leases` or time is up. Kept nowhere.
     */
    serversByShard: (servers: ReadonlyArray<string>, leases: ReadonlyArray<string>) =>
      new Promise<ShardServers>((resolve) => {
        const question = crypto.randomUUID()
        const missing = new Set(leases)
        let found: ShardServers = {}
        const finish = () => {
          clearTimeout(timer)
          this.questions.delete(question)
          resolve(found)
        }
        const timer = setTimeout(finish, ANSWER_WAIT_MS)
        this.questions.set(question, (shards) => {
          found = { ...found, ...shards }
          for (const lease of Object.keys(shards)) missing.delete(lease)
          if (missing.size === 0) finish()
        })
        this.announce(ANSWERERS, JSON.stringify({ question, servers } satisfies ServersQuestion))
      }),
    announceVoiceOptOut: (change: VoiceOptOutChange) =>
      this.announce(OPT_OUT_LISTENERS, JSON.stringify(change)),
    /** A bot's online state, token, intents, presence, requests, or running workflows changed. */
    announceBot: (botId: string, workflows = false) =>
      this.announce(
        BOT_LISTENERS,
        JSON.stringify({ bot: botId, ...(workflows && { workflows }) } satisfies BotChange),
      ),
  }

  private announce(tag: string, message: string) {
    for (const socket of this.ctx.getWebSockets(tag)) {
      try {
        socket.send(message)
      } catch {
        // Closing; it listens again and reads everything afresh.
      }
    }
  }
}
