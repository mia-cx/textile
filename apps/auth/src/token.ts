/**
 * Bringing a bot's token to the dashboard: to add a bot from the browser, or to replace its token
 * after resetting it in the Developer Portal. Holding a bot's token is access to it, so this needs
 * no access beforehand: the token is checked with Discord as its bot's own, then recorded as an
 * agent call with it would be. A bot host is asked to bring the bot online with it, storing it in
 * place of any old one, and the person is linked to it. Links made with an old token lapse once it's
 * replaced. Once a bot host stores a new token, the bot's change log records who brought it, from
 * the dashboard. The token never comes back in any answer. The confirm page adds a bot the same way,
 * but only for someone Discord names as managing it (`consent.ts`).
 */
import { type RemoteAnswer, restErrorOf } from '@textile/discord-api/remote'
import { botIdFromToken } from './hosts.ts'

const UNAUTHORIZED = 401

/** A brought token's outcome: its bot, now linked, or why it was refused. */
export type Brought = { readonly botId: string } | { readonly refused: string }

export const tokenReplacer =
  ({
    verify,
    refuses,
    record,
  }: {
    /** Check `token` with Discord as bot `botId`'s, through its broker. */
    readonly verify: (botId: string, token: string, actorId: string) => Promise<RemoteAnswer>
    /** Why `actorId` may not bring the bot, going by what `verify` read, if they may not. */
    readonly refuses?: (verified: unknown, actorId: string) => string | undefined
    /** Record a call with `token`, as central does for each agent call; rejects when it can't. */
    readonly record: (
      botId: string,
      token: string,
      actorId: string,
      verified: boolean,
      via: 'dashboard',
    ) => Promise<void>
  }) =>
  async (token: string, actorId: string): Promise<Brought> => {
    const botId = botIdFromToken(token)
    if (botId === undefined) {
      return {
        refused: "That isn't a bot token. Copy it from the bot's page in the Developer Portal.",
      }
    }
    const verified = await verify(botId, token, actorId).catch(() => undefined)
    if (!verified?.ok) {
      // Only a 401 says the token is bad. Resetting a good one would cut off everything that uses it.
      const error = verified === undefined ? undefined : restErrorOf(verified.error)
      return {
        refused:
          error?._tag === 'DiscordApiError' && error.httpStatus === UNAUTHORIZED
            ? 'Discord refused that token. Reset it in the Developer Portal and paste the new one.'
            : "Discord couldn't be asked about that token. Try again in a minute.",
      }
    }
    const refused = refuses?.(verified.value, actorId)
    if (refused !== undefined) return { refused }
    // Checked with Discord just now, so an agent still calling with an old token can't displace it.
    const recorded = await record(botId, token, actorId, true, 'dashboard').then(
      () => true,
      () => false,
    )
    return recorded
      ? { botId }
      : { refused: "Textile couldn't store that token. Try again in a minute." }
  }
