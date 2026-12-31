/**
 * Which bot an agent acts as when it sends no bot token, and whether it may. Three things must hold
 * on every request, each read afresh:
 *
 * 1. The agent's client grant names the bot. Its person chose the grant's bots at consent.
 * 2. Discord takes the bot's stored token.
 * 3. Discord names the person as the bot's owner, or on its team with a role that manages it.
 *
 * The second and third are one call, the bot's application read with its stored token, which takes
 * the place of the token check a request that brings a token gets. Having once called with the bot's
 * token counts for nothing here, so someone who leaves the team is refused on their next request.
 */
import { roleOn } from '@textile/discord-api/managers'
import { restErrorOf } from '@textile/discord-api/remote'
import type { Storage } from '@textile/storage'
import { type AgentBroker, botOf } from './broker.ts'

/** An agent signed in through a client grant, and the person whose login it is. */
export interface GrantedAgent {
  readonly actorId: string
  readonly grantId: string
}

/** Why an agent may not act, for whoever reads the answer: `message` says what to do about it. */
export interface Refused {
  readonly status: number
  readonly error: string
  readonly message: string
  /** Seconds until it's worth trying again, when it is. */
  readonly retryAfter?: number
}

/** The bot an agent acts as, or why it doesn't. */
export type Choice = { readonly botId: string } | { readonly refused: Refused }

const UNAUTHORIZED = 401

const refused = (status: number, error: string, message: string, retryAfter?: number) => ({
  refused: { status, error, message, ...(retryAfter === undefined ? {} : { retryAfter }) },
})

const unavailable = () =>
  refused(
    503,
    'bot_unavailable',
    "This bot can't be reached right now. If it was just added to Textile, it's ready in a few seconds. Try again.",
    5,
  )

/** Why the bot's application couldn't be read with its stored token. */
const unread = (encoded: unknown) => {
  const error = restErrorOf(encoded)
  if (error._tag === 'DiscordRateLimitError') {
    const seconds = Math.ceil(error.retryAfterMs / 1000)
    return refused(
      429,
      'discord_rate_limited',
      `Discord is limiting this bot's requests. Try again in ${seconds} seconds.`,
      seconds,
    )
  }
  return error._tag === 'DiscordApiError' && error.httpStatus === UNAUTHORIZED
    ? refused(
        403,
        'bot_token_refused',
        "Discord refuses this bot's token. Its owner can replace it on the Textile dashboard.",
      )
    : unavailable()
}

/**
 * Why `userId` may not act as bot `botId`, as Discord answers its stored token now, or undefined
 * when they may.
 */
export const notManaging = async (
  bots: DurableObjectNamespace<AgentBroker>,
  botId: string,
  userId: string,
) => {
  const application = await botOf(bots, botId)
    .readApplication(botId)
    .catch(() => undefined)
  if (application === undefined) return unavailable()
  if (!application.ok) return unread(application.error)
  const role = roleOn(application.value, userId)
  if (role === 'manage') return undefined
  return refused(
    403,
    'not_bot_manager',
    role === 'view'
      ? 'You can see this bot but not act as it: its Discord team gives you the Read-only role.'
      : "Discord doesn't name you as this bot's owner or on its team, so you can't act as it.",
  )
}

export const actingBots = (
  bots: DurableObjectNamespace<AgentBroker>,
  storage: () => Promise<Pick<Storage, 'grantedBots'>>,
) => {
  /** The grant's bots, or undefined while storage can't be read. */
  const granted = ({ grantId, actorId }: GrantedAgent) =>
    storage()
      .then((stored) => stored.grantedBots(grantId, actorId))
      .catch(() => undefined)

  /** Each bot as `name (ID)`, or by its ID alone while Discord can't name it. */
  const named = async (botIds: ReadonlyArray<string>) =>
    (
      await Promise.all(
        botIds.map(async (botId) => {
          const user = (await botOf(bots, botId)
            .user(botId)
            .catch(() => undefined)) as { readonly username?: unknown } | undefined
          return typeof user?.username === 'string' ? `${user.username} (${botId})` : botId
        }),
      )
    ).join(', ')

  return {
    granted,
    named,

    /** The bot `asked` for by application ID, or the grant's only one, once it may act as it. */
    choose: async (agent: GrantedAgent, asked: unknown): Promise<Choice> => {
      const botIds = await granted(agent)
      if (botIds === undefined) return unavailable()
      if (botIds.length === 0) {
        return refused(
          403,
          'no_bots',
          'This client may not act as any bot. Connect it to Textile again and choose its bots.',
        )
      }
      const botId =
        asked === undefined && botIds.length === 1
          ? botIds[0]
          : botIds.find((granted) => granted === asked)
      if (botId === undefined) {
        const choices = await named(botIds)
        return asked === undefined
          ? refused(
              400,
              'bot_required',
              `Name the bot to act as in bot_id, by application ID: ${choices}.`,
            )
          : refused(
              403,
              'bot_not_granted',
              `This client may not act as that bot. It may act as ${choices}. To use another, connect it to Textile again and choose that bot.`,
            )
      }
      return (await notManaging(bots, botId, agent.actorId)) ?? { botId }
    },
  }
}
