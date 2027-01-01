/**
 * Bringing a bot's token to Textile: to add a bot, on the dashboard or the confirm page, or to
 * replace its token on the dashboard after resetting it in the Developer Portal. Only someone Discord
 * names as managing the bot may, going by what its application says when asked with that token. So
 * nothing stored is needed beforehand: a manager whose access lapsed with a reset token gets it back
 * this way. An agent call that carries a token has its own rule, in `central.ts`. A bot host is asked
 * to bring the bot online with the token, storing it in place of any old one, and the person is linked
 * to it. Links made with an old token lapse once it's replaced. Once a bot host stores a new token,
 * the bot's change log records who brought it, from the dashboard. The token never comes back in any
 * answer.
 */
import { managersOf, roleOn } from '@textile/discord-api/managers'
import { restErrorOf } from '@textile/discord-api/remote'
import type { Person } from '@textile/login'
import type { Storage } from '@textile/storage'
import { type AgentBroker, botOf } from './broker.ts'
import { botIdFromToken } from './hosts.ts'

const UNAUTHORIZED = 401
const APPLICATION = {
  method: 'GET',
  route: '/applications/@me',
  operationFamily: 'application',
} as const

/** A brought token's outcome: its bot, now linked, or why it was refused. */
export type Brought =
  | { readonly botId: string; readonly name: string | null }
  | { readonly refused: string }

/** A Discord user's name, or null. */
export const nameOf = (user: unknown) =>
  typeof user === 'object' &&
  user !== null &&
  'username' in user &&
  typeof user.username === 'string'
    ? user.username
    : null

/** The name of an application's bot, which its application carries. */
const botNameIn = (application: unknown) =>
  typeof application === 'object' && application !== null && 'bot' in application
    ? nameOf(application.bot)
    : null

/** Why `person` may not bring the token of `application`'s bot, or undefined when they manage it. */
const refusalOf = (application: unknown, { id, username }: Person) => {
  const role = roleOn(application, id)
  if (role === 'manage') return undefined
  const bot = botNameIn(application) ?? 'this bot'
  const account = username === undefined ? '' : ` You're signed in as @${username}.`
  return role === 'view'
    ? `Your role on ${bot}'s team in the Discord Developer Portal is Read-only, so you can't add it or change its token.${account} Ask the owner for another role, or sign in with the account that manages the bot.`
    : `Only ${bot}'s owner and team members in the Discord Developer Portal can add it or change its token.${account} Ask the owner for a team invite and accept it, or sign in with the account that manages the bot.`
}

export const tokenReplacer =
  ({
    bots,
    storage,
    record,
  }: {
    readonly bots: DurableObjectNamespace<AgentBroker>
    readonly storage: () => Promise<Pick<Storage, 'setBotTeam'>>
    /** Record a call with `token`, as central does for each agent call; rejects when it can't. */
    readonly record: (
      botId: string,
      token: string,
      actorId: string,
      verified: boolean,
      via: 'dashboard',
    ) => Promise<void>
  }) =>
  async (person: Person, token: string): Promise<Brought> => {
    const botId = botIdFromToken(token)
    if (botId === undefined) {
      return {
        refused: "That isn't a bot token. Copy it from the bot's page in the Developer Portal.",
      }
    }
    // The broker checks that the token is this bot's before it makes the call.
    const read = await botOf(bots, botId)
      .agent(botId, token, APPLICATION, person.id)
      .catch(() => undefined)
    if (!read?.ok) {
      // Only a 401 says the token is bad. Resetting a good one would cut off everything that uses it.
      const error = read === undefined ? undefined : restErrorOf(read.error)
      return {
        refused:
          error?._tag === 'DiscordApiError' && error.httpStatus === UNAUTHORIZED
            ? 'Discord refused that token. Reset it in the Developer Portal and paste the new one.'
            : "Discord couldn't be asked about that token. Try again in a minute.",
      }
    }
    const application = read.value
    const refused = refusalOf(application, person)
    if (refused !== undefined) return { refused }
    try {
      // Kept now, since the team can't be read with the stored token until a bot host has stored it,
      // and before the token, so a failure here leaves no token recorded.
      await (await storage()).setBotTeam(botId, managersOf(application), Date.now())
      // Checked with Discord just now, so an agent still calling with an old token can't displace it.
      await record(botId, token, person.id, true, 'dashboard')
    } catch {
      return { refused: "Textile couldn't store that token. Try again in a minute." }
    }
    return { botId, name: botNameIn(application) }
  }
