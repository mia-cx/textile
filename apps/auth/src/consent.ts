/**
 * The bots the confirm page offers when a person connects an agent: those Discord names them as
 * managing, the same rule each of the agent's requests is held to (`acting.ts`). Someone who only
 * holds a bot's token isn't offered it, since the agent couldn't act as it, and can't add it.
 */
import { managersOf, roleOn } from '@textile/discord-api/managers'
import type { BotChoices } from '@textile/login'
import type { Storage } from '@textile/storage'
import { type AgentBroker, botOf } from './broker.ts'
import { refreshTeamsOf, within } from './team.ts'
import { tokenReplacer } from './token.ts'

/** How long the page waits for a bot's name, which it can do without: its ID shows beside it. */
const NAME_WAIT_MS = 1_000
const APPLICATION = {
  method: 'GET',
  route: '/applications/@me',
  operationFamily: 'application',
} as const

/** A Discord user's name, or null. */
const nameOf = (user: unknown) =>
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

export const botChoices = ({
  bots,
  storage,
  refreshTeam,
  record,
}: {
  readonly bots: DurableObjectNamespace<AgentBroker>
  readonly storage: () => Promise<Pick<Storage, 'teamsToCheck' | 'managedBots' | 'setBotTeam'>>
  /** Read a bot's team from Discord again if it's stale (`team.ts`). */
  readonly refreshTeam: (botId: string) => Promise<void>
  /** Hand a checked token to a bot host to store, as `callRecorder` does. */
  readonly record: Parameters<typeof tokenReplacer>[0]['record']
}): BotChoices => ({
  of: async (userId) => {
    const stored = await storage()
    await refreshTeamsOf(stored, refreshTeam, userId)
    // One whose team couldn't be read again just now is offered all the same: Discord is asked again
    // on each of the agent's requests, so someone who left it gives the agent nothing.
    const managed = await stored.managedBots(userId)
    return Promise.all(
      managed.map(async (id) => ({
        id,
        name: nameOf(await within(NAME_WAIT_MS, botOf(bots, id).user(id)).catch(() => undefined)),
      })),
    )
  },
  add: async (userId, token) => {
    let application: unknown
    const bring = tokenReplacer({
      verify: async (botId, brought) => {
        const answer = await botOf(bots, botId).agent(botId, brought, APPLICATION, userId)
        if (answer.ok) application = answer.value
        return answer
      },
      refuses: (read, actorId) =>
        roleOn(read, actorId) === 'manage'
          ? undefined
          : "You can't add that bot: Discord doesn't name you as its owner or as managing it on its team.",
      record,
    })
    const brought = await bring(token, userId)
    if ('refused' in brought) return brought
    const { botId } = brought
    // Kept now, since the team can't be read with the stored token until a bot host has stored it.
    await (await storage()).setBotTeam(botId, managersOf(application), Date.now())
    return { bot: { id: botId, name: botNameIn(application) } }
  },
})
