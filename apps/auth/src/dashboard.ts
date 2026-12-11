/**
 * The dashboard's API: what textile.cx shows a signed-in person about the bots they manage. The
 * site reaches it through its service binding to this Worker, with the person's relay token.
 */
import type { Storage } from '@textile/storage'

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
  /** Discord refused its stored token, so it stays offline until the token is replaced. */
  readonly refused: boolean
}

export interface Dashboard {
  /** The bots `userId` manages, in ID order. */
  readonly bots: (userId: string) => Promise<ReadonlyArray<DashboardBot>>
}

/** A bot's Discord user, as far as the dashboard reads it. */
interface BotUser {
  readonly username: string
  readonly avatar: string | null
}

const CDN = 'https://cdn.discordapp.com'
/** Discord's default avatars, picked by the user ID's timestamp bits. */
const DEFAULT_AVATARS = 6n
const ID_TIMESTAMP_SHIFT = 22n

const avatarUrl = (id: string, avatar: string | null) =>
  avatar === null
    ? `${CDN}/embed/avatars/${(BigInt(id) >> ID_TIMESTAMP_SHIFT) % DEFAULT_AVATARS}.png`
    : `${CDN}/avatars/${id}/${avatar}.png?size=128`

const isBotUser = (user: unknown): user is BotUser =>
  typeof user === 'object' &&
  user !== null &&
  'username' in user &&
  typeof user.username === 'string' &&
  'avatar' in user &&
  (user.avatar === null || typeof user.avatar === 'string')

export const createDashboard = ({
  storage,
  user,
}: {
  readonly storage: () => Promise<Pick<Storage, 'linkedBots'>>
  /** The bot's own Discord user, through its broker, which holds its token. Without a broker, none. */
  readonly user?: ((botId: string) => Promise<unknown>) | undefined
}): Dashboard => ({
  bots: async (userId) => {
    const linked = await (await storage()).linkedBots(userId)
    // A bot Discord can't be asked about, or refused the token of, still lists, by ID.
    const users = await Promise.allSettled(
      linked.map(({ botId, rejectedCode }) => (rejectedCode === null ? user?.(botId) : null)),
    )
    return linked.map(({ botId, running, rejectedCode }, at) => {
      const answer = users[at]
      const found = answer?.status === 'fulfilled' && isBotUser(answer.value) ? answer.value : null
      return {
        id: botId,
        name: found?.username ?? null,
        avatarUrl: avatarUrl(botId, found?.avatar ?? null),
        running,
        refused: rejectedCode !== null,
      }
    })
  },
})
