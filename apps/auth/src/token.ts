/**
 * Replacing a bot's stored token from the dashboard, as after resetting it in the Developer
 * Portal. The new token is checked with Discord as the bot's, then recorded as an agent call with it
 * would be: a bot host is asked to bring the bot online with it, storing it in place of the old one,
 * and the person is linked to it. Links made with the old token lapse once it's replaced.
 */
import type { RemoteAnswer } from '@textile/discord-api/remote'
import { botIdFromToken } from './hosts.ts'

export const tokenReplacer =
  ({
    verify,
    record,
  }: {
    /** Check `token` with Discord as bot `botId`'s, through its broker. */
    readonly verify: (botId: string, token: string) => Promise<RemoteAnswer>
    /** Record an agent call with `token`, as central does for each one. */
    readonly record: (botId: string, token: string, actorId: string) => Promise<void>
  }) =>
  async (botId: string, token: string, actorId: string): Promise<string | undefined> => {
    if (botIdFromToken(token) !== botId) {
      return "That token is another bot's, or not a bot token. Paste this bot's token from the Developer Portal."
    }
    const verified = await verify(botId, token).catch(() => undefined)
    if (verified === undefined)
      return "Discord couldn't be asked about that token. Try again in a minute."
    if (!verified.ok) {
      return 'Discord refused that token. Reset it in the Developer Portal and paste the new one.'
    }
    await record(botId, token, actorId)
    return undefined
  }
