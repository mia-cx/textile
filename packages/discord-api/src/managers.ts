/**
 * Who Discord says manages a bot: its application's owner, or the members of the team that owns it,
 * as `GET /applications/@me` answers the bot's own token.
 */

/** Someone who manages a bot, or whose team role on it only lets them look. */
export interface BotManager {
  readonly userId: string
  readonly role: 'manage' | 'view'
}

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
export const managersOf = (application: unknown): ReadonlyArray<BotManager> => {
  const team = record(record(application)?.team)
  if (team === undefined) {
    const owner = idOf(record(application)?.owner)
    return owner === undefined ? [] : [{ userId: owner, role: 'manage' }]
  }
  const members = Array.isArray(team.members) ? team.members : []
  const found = new Map<string, BotManager['role']>()
  for (const member of members.map(record)) {
    const userId = idOf(member?.user)
    if (userId === undefined || member?.membership_state !== ACCEPTED) continue
    found.set(userId, member.role === READ_ONLY ? 'view' : 'manage')
  }
  if (typeof team.owner_user_id === 'string') found.set(team.owner_user_id, 'manage')
  return [...found].map(([userId, role]) => ({ userId, role }))
}

/** `userId`'s role on the bot of `application`, or undefined when Discord names them nowhere on it. */
export const roleOn = (application: unknown, userId: string): BotManager['role'] | undefined =>
  managersOf(application).find((manager) => manager.userId === userId)?.role

/**
 * The one person an application belongs to: when a team owns it, the team's owner and none of its
 * other members.
 */
export const ownerOf = (application: unknown): string | undefined => {
  const team = record(record(application)?.team)
  if (team === undefined) return idOf(record(application)?.owner)
  return typeof team.owner_user_id === 'string' ? team.owner_user_id : undefined
}
