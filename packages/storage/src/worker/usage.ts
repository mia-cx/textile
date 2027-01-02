/** How much Textile is used, as totals alone: no query here returns or stores who or what it counted. */
import type { StoredUsageMetric, UsageDay, UsageTotals } from '../usage.ts'
import { hasAccess } from './access.ts'
import type { D1Database } from './cloudflare.ts'
import { GRANT_IDLE_MS, HELD } from './rules.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/**
 * How long after a day ends it can be recorded. An agent keeps only its newest use, so the people
 * first seen since midnight can't be told from that day's, and the count is off by them.
 */
const RECORD_WITHIN_MS = 2 * 60 * 60 * 1000

/** People with access whose agents were used in the `days` days ending with the one counted. */
const active = (days: number) => `SELECT count(DISTINCT user_id) FROM client_grants
  WHERE last_used_at >= ?1 - ${(days - 1) * DAY_MS} AND ${hasAccess('client_grants.user_id')}`

/** Each metric's count, for the day that starts at ?1, as of ?2. */
const COUNTS: Readonly<Record<StoredUsageMetric, string>> = {
  peopleWithAccess: `SELECT count(*) FROM (
    SELECT user_id FROM invited_people WHERE removed_at IS NULL
    UNION SELECT t.value FROM allowlist, json_each(allowlist.user_ids) t
  )`,
  activeDay: active(1),
  active7Days: active(7),
  active30Days: active(30),
  agents: `SELECT count(*) FROM client_grants
    WHERE revoked_at IS NULL AND coalesce(last_used_at, created_at) >= ?2 - ${GRANT_IDLE_MS}`,
  bots: 'SELECT count(*) FROM bots',
  botsKeptOnline: `SELECT count(*) FROM bots WHERE rejected_code IS NULL AND ${HELD}`,
  botsWithWorkflows:
    'SELECT count(DISTINCT bot_id) FROM workflows WHERE enabled_revision IS NOT NULL',
  enabledWorkflows: 'SELECT count(*) FROM workflows WHERE enabled_revision IS NOT NULL',
  // The last ID given out, since runs are deleted after days but their IDs are never used again.
  runs: "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'workflow_runs'), 0)",
  publishes: `SELECT count(*) FROM workflow_changes
    WHERE action = 'publish' AND at >= ?1 AND at < ?1 + ${DAY_MS}`,
}
const COUNTED = `counted (metric, value) AS (VALUES ${Object.entries(COUNTS)
  .map(([metric, count]) => `('${metric}', (${count}))`)
  .join(', ')})`

const startOfDay = (at: Date) => Math.floor(at.getTime() / DAY_MS) * DAY_MS

export const usageMethods = (db: D1Database) => ({
  // One statement, so a day is recorded whole or not at all, and by one of two callers at once.
  recordUsage: async (now: Date, waitlistEntries: number | null) => {
    const today = startOfDay(now)
    if (now.getTime() - today >= RECORD_WITHIN_MS) return
    const ended = today - DAY_MS
    await db
      .prepare(
        `WITH ${COUNTED}
         INSERT INTO usage_days (day, metric, value)
         SELECT ?3, metric, value FROM (
           SELECT metric, value FROM counted UNION ALL SELECT 'waitlistEntries', ?4
         ) WHERE value IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usage_days WHERE day = ?3)`,
      )
      .bind(ended, now.getTime(), new Date(ended).toISOString().slice(0, 10), waitlistEntries)
      .run()
  },
  usageNow: async (now: Date): Promise<UsageTotals> => {
    const { results } = await db
      .prepare(`WITH ${COUNTED} SELECT metric, value FROM counted`)
      .bind(startOfDay(now), now.getTime())
      .all<{ metric: string; value: number }>()
    return Object.fromEntries(results.map(({ metric, value }) => [metric, value]))
  },
  usageDays: async (limit: number): Promise<ReadonlyArray<UsageDay>> => {
    const { results } = await db
      .prepare(
        `SELECT day, json_group_object(metric, value) AS totals FROM usage_days
         GROUP BY day ORDER BY day DESC LIMIT ?`,
      )
      .bind(limit)
      .all<{ day: string; totals: string }>()
    return results.reverse().map(({ day, totals }) => ({ day, totals: JSON.parse(totals) }))
  },
})
