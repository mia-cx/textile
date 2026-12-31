/**
 * Who Discord says manages a bot (`managersOf`), kept in storage beside the token links, so a team
 * member sees the bot in the dashboard without ever supplying its token, and read again once it's
 * older than `TEAM_FRESH_MS`, so leaving the team ends their access.
 */
import { managersOf } from '@textile/discord-api/managers'
import type { Storage } from '@textile/storage'

/**
 * How long a bot's team, once read from Discord, is trusted: it's read again after this, and a
 * team that can't be read again, as after its token was reset, grants nothing past it. So a
 * removed member loses access within this window, even when Discord stops answering.
 */
export const TEAM_FRESH_MS = 10 * 60 * 1000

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
