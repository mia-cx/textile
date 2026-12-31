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
/** How many stale teams a page listing someone's bots has read from Discord, at most. */
const TEAMS_PER_LISTING = 20
/** How long a page listing what several bots answer waits for them, so one slow bot can't hold it. */
export const LISTING_WAIT_MS = 2_000

/** What `work` resolves with, failing once `ms` pass. `work` goes on. */
export const within = async <A>(ms: number, work: Promise<A>): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Before listing `userId`'s bots, read the stale teams that may name them from Discord again: their
 * own, and some of other people's bots, so an owner finds a bot nobody read the team of. Those are
 * strangers' bots, and one Discord is limiting can take as long as it likes, so the list waits only
 * a moment. The reads go on, and count for the next list.
 */
export const refreshTeamsOf = async (
  stored: Pick<Storage, 'teamsToCheck'>,
  refreshTeam: (botId: string) => Promise<void>,
  userId: string,
) => {
  const before = Date.now() - TEAM_FRESH_MS
  const stale = await stored.teamsToCheck(userId, before, TEAMS_PER_LISTING)
  await within(LISTING_WAIT_MS, Promise.allSettled(stale.map(refreshTeam))).catch(() => {})
}

/**
 * Read bot `botId`'s team from Discord again when it was read more than `TEAM_FRESH_MS` ago, or
 * never. `application` reads the bot's application with its stored token, through its broker.
 * When Discord can't be asked, as before the bot's token is stored, the team stays as it was. The
 * attempt is recorded first, so a bot whose read fails or hangs isn't the first tried next time.
 */
export const teamRefresher =
  (
    storage: () => Promise<Pick<Storage, 'setBotTeam' | 'botTeamCheckedAt' | 'tryBotTeam'>>,
    application: (botId: string) => Promise<unknown>,
    now: () => number = Date.now,
  ) =>
  async (botId: string) => {
    const stored = await storage()
    const checkedAt = await stored.botTeamCheckedAt(botId)
    if (checkedAt !== undefined && now() - checkedAt < TEAM_FRESH_MS) return
    await stored.tryBotTeam(botId, now())
    const read = await application(botId).catch(() => undefined)
    if (read === undefined) return
    await stored.setBotTeam(botId, managersOf(read), now())
  }
