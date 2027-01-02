/** Who has access to Textile, as far as storage knows, and the invite links people get it by. */
import { randomBytes } from 'node:crypto'
import type {
  InvitedPerson,
  InviteLink,
  InviteState,
  NewInviteLink,
  OwnInvite,
} from '../invites.ts'
import { INVITES_PER_PERSON } from '../invites.ts'
import type { D1Database } from './cloudflare.ts'

/** 128 random bits, so nobody finds a link by guessing. */
const newCode = () => randomBytes(16).toString('base64url')

/**
 * Whether the person whose ID the SQL `id` gives has access: they joined by invite and weren't
 * removed, or central's list names them. True until central first wrote its list.
 */
export const hasAccess = (id: string) => `(
  EXISTS (SELECT 1 FROM invited_people i WHERE i.user_id = ${id} AND i.removed_at IS NULL)
  OR NOT EXISTS (SELECT 1 FROM allowlist)
  OR EXISTS (SELECT 1 FROM allowlist, json_each(allowlist.user_ids) t WHERE t.value = ${id})
)`

/**
 * How many people joined through link `l`. For a person's own, through every link they had, so a new
 * one brings no new invites. Someone removed still counts.
 */
const JOINED = `(
  SELECT count(*) FROM invited_people p JOIN invite_links u ON u.code = p.code
  WHERE u.code = l.code OR u.made_by = l.made_by
)`
const LIMIT = `coalesce(l.max_people, ${INVITES_PER_PERSON})`
/** Link `l`'s `InviteState`. */
const STATE = `CASE
  WHEN l.stopped_at IS NOT NULL OR (l.made_by IS NOT NULL AND NOT ${hasAccess('l.made_by')})
    THEN 'stopped'
  WHEN l.ends_at <= unixepoch() * 1000 THEN 'ended'
  WHEN ${JOINED} >= ${LIMIT} THEN 'used-up'
  ELSE 'open'
END`

const dateOf = (time: number | null) => (time === null ? null : new Date(time))

export const accessMethods = (db: D1Database) => {
  const invited = (userId: string) =>
    db.prepare('SELECT 1 FROM invited_people WHERE user_id = ? AND removed_at IS NULL').bind(userId)
  /** Makes `userId`'s own link, unless they have one that works. */
  const makeOwn = (userId: string) =>
    db
      .prepare(
        'INSERT INTO invite_links (code, made_by, made_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      )
      .bind(newCode(), userId, Date.now())

  return {
    isAllowedUser: async (userId: string) => {
      const answer = await db
        .prepare(`SELECT ${hasAccess('?1')} AS allowed`)
        .bind(userId)
        .first<{ allowed: number }>()
      return answer?.allowed === 1
    },
    isInvited: async (userId: string) => (await invited(userId).first()) !== null,
    inviteState: async (code: string): Promise<InviteState> => {
      const link = await db
        .prepare(`SELECT ${STATE} AS state FROM invite_links l WHERE l.code = ?`)
        .bind(code)
        .first<{ state: InviteState }>()
      return link?.state ?? 'unknown'
    },
    // One statement counts and inserts, so of two people at once only one takes the last invite.
    // Someone who has a row, removed or not, never gets another.
    useInvite: async (code: string, userId: string) => {
      const [, standing] = await db.batch([
        db
          .prepare(
            `INSERT INTO invited_people (user_id, code, joined_at)
             SELECT ?2, l.code, ?3 FROM invite_links l WHERE l.code = ?1 AND ${STATE} = 'open'
             ON CONFLICT (user_id) DO NOTHING`,
          )
          .bind(code, userId, Date.now()),
        invited(userId),
      ])
      return standing !== undefined && standing.results.length > 0
    },
    ownInvite: async (userId: string): Promise<OwnInvite> => {
      const [, found] = await db.batch<{ code: string; joined: number; people: number }>([
        makeOwn(userId),
        db
          .prepare(
            `SELECT l.code, ${JOINED} AS joined, ${LIMIT} AS people FROM invite_links l
             WHERE l.made_by = ? AND l.stopped_at IS NULL`,
          )
          .bind(userId),
      ])
      const link = found?.results[0]
      if (link === undefined) throw new Error('The invite link was not made.')
      // Fewer than none once INVITES_PER_PERSON is lowered.
      return { code: link.code, left: Math.max(0, link.people - link.joined), limit: link.people }
    },
    replaceInvite: async (userId: string) => {
      await db.batch([
        db
          .prepare(
            'UPDATE invite_links SET stopped_at = ? WHERE made_by = ? AND stopped_at IS NULL',
          )
          .bind(Date.now(), userId),
        makeOwn(userId),
      ])
    },
    makeInviteLink: async ({ name, limit, endsAt }: NewInviteLink) => {
      const code = newCode()
      const { meta } = await db
        .prepare(
          `INSERT INTO invite_links (code, name, max_people, ends_at, made_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING`,
        )
        .bind(code, name, limit, endsAt?.getTime() ?? null, Date.now())
        .run()
      return meta.changes > 0 ? code : undefined
    },
    stopInviteLink: async (name: string) => {
      const { meta } = await db
        .prepare('UPDATE invite_links SET stopped_at = coalesce(stopped_at, ?) WHERE name = ?')
        .bind(Date.now(), name)
        .run()
      return meta.changes > 0
    },
    inviteLinks: async (): Promise<ReadonlyArray<InviteLink>> => {
      const { results } = await db
        .prepare(
          `SELECT l.code, l.name, l.ends_at, ${LIMIT} AS people, ${JOINED} AS joined, ${STATE} AS state
           FROM invite_links l WHERE l.name IS NOT NULL ORDER BY l.made_at, l.name`,
        )
        .all<{
          code: string
          name: string
          ends_at: number | null
          people: number
          joined: number
          state: InviteState
        }>()
      return results.map(({ code, name, ends_at, people, joined, state }) => ({
        code,
        name,
        limit: people,
        endsAt: dateOf(ends_at),
        joined,
        state,
      }))
    },
    invitedPeople: async (): Promise<ReadonlyArray<InvitedPerson>> => {
      const { results } = await db
        .prepare(
          `SELECT p.user_id, l.name, l.made_by, p.joined_at, p.removed_at
           FROM invited_people p LEFT JOIN invite_links l ON l.code = p.code
           ORDER BY coalesce(p.joined_at, p.removed_at), p.user_id`,
        )
        .all<{
          user_id: string
          name: string | null
          made_by: string | null
          joined_at: number | null
          removed_at: number | null
        }>()
      return results.map((row) => ({
        userId: row.user_id,
        link: row.name,
        invitedBy: row.made_by,
        joinedAt: dateOf(row.joined_at),
        removedAt: dateOf(row.removed_at),
      }))
    },
    // Also someone who never joined by invite, so nobody taken off central's list comes back by one.
    removePerson: async (userId: string) => {
      const removed = await db
        .prepare(
          `INSERT INTO invited_people (user_id, removed_at) VALUES (?, ?)
           ON CONFLICT (user_id) DO UPDATE SET removed_at = coalesce(removed_at, excluded.removed_at)
           RETURNING joined_at`,
        )
        .bind(userId, Date.now())
        .first<{ joined_at: number | null }>()
      return removed !== null && removed.joined_at !== null
    },
    // The row of someone who never joined goes, since without `removed_at` it would let them in.
    restorePerson: async (userId: string) => {
      const [unblocked, restored] = await db.batch([
        db
          .prepare('DELETE FROM invited_people WHERE user_id = ? AND joined_at IS NULL')
          .bind(userId),
        db
          .prepare(
            `UPDATE invited_people SET removed_at = NULL
             WHERE user_id = ? AND removed_at IS NOT NULL`,
          )
          .bind(userId),
      ])
      return (unblocked?.meta.changes ?? 0) + (restored?.meta.changes ?? 0) > 0
    },
  }
}
