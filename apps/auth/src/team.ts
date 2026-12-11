/**
 * Who Discord says manages a bot: its application's owner, or the members of the team that owns it,
 * as `GET /oauth2/applications/@me` answers the bot's own token. Kept in storage beside the token
 * links, so a team member sees the bot in the dashboard without ever supplying its token, and
 * read again once it's older than `TEAM_FRESH_MS`, so leaving the team ends their access.
 */
import type { Storage, TeamMember } from '@textile/storage'

/** How long a bot's team, once read from Discord, is trusted before it's read again. */
export const TEAM_FRESH_MS = 10 * 60 * 1000
/**
 * How long a team read from Discord still grants access while it can't be read again, as when
 * the bot's token was reset: twice the fresh window, so a refresh that fails once never locks
 * anyone out, and a removed member's access never outlives it.
 */
export const TEAM_TRUSTED_MS = 2 * TEAM_FRESH_MS

/** A team member Discord has accepted, rather than invited. */
const ACCEPTED = 2
/** The Read-only team role, which may look but not change. Admin and Developer manage. */
const READ_ONLY = 'read_only'

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

const idOf = (value: unknown) => {
  const id = record(value)?.id
  return typeof id === 'string' ? id : undefined
}

/**
 * The people an application names as managing its bot. A team-owned application's `owner` is the
 * team itself, so its people come from the team: its owner, and each accepted member by role. An
 * invite that isn't accepted names nobody.
 */
export const managersOf = (application: unknown): ReadonlyArray<TeamMember> => {
  const team = record(record(application)?.team)
  if (team === undefined) {
    const owner = idOf(record(application)?.owner)
    return owner === undefined ? [] : [{ userId: owner, role: 'manage' }]
  }
  const members = Array.isArray(team.members) ? team.members : []
  const found = new Map<string, TeamMember['role']>()
  for (const member of members.map(record)) {
    const userId = idOf(member?.user)
    if (userId === undefined || member?.membership_state !== ACCEPTED) continue
    found.set(userId, member.role === READ_ONLY ? 'view' : 'manage')
  }
  if (typeof team.owner_user_id === 'string') found.set(team.owner_user_id, 'manage')
  return [...found].map(([userId, role]) => ({ userId, role }))
}

/**
 * Read bot `botId`'s team from Discord again when it was read more than `TEAM_FRESH_MS` ago, or
 * never. `application` reads the bot's application with its stored token, through its broker.
 * When Discord can't be asked, as before the bot's token is stored, the team stays as it was.
 */
export const teamRefresher =
  (
    storage: () => Promise<Pick<Storage, 'setBotTeam' | 'botTeamCheckedAt'>>,
    application: (botId: string) => Promise<unknown>,
    now: () => number = Date.now,
  ) =>
  async (botId: string) => {
    const stored = await storage()
    const checkedAt = await stored.botTeamCheckedAt(botId)
    if (checkedAt !== undefined && now() - checkedAt < TEAM_FRESH_MS) return
    const read = await application(botId).catch(() => undefined)
    if (read === undefined) return
    await stored.setBotTeam(botId, managersOf(read), now())
  }
