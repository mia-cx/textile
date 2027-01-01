/**
 * The bots the confirm page offers when a person connects an agent: those Discord names them as
 * managing, the same rule each of the agent's requests is held to (`acting.ts`). Someone who only
 * holds a bot's token isn't offered it, since the agent couldn't act as it, and can't add it.
 */
import type { BotChoices, Person } from '@textile/login'
import type { Storage } from '@textile/storage'
import { type AgentBroker, botOf } from './broker.ts'
import { refreshTeamsOf, within } from './team.ts'
import { type Brought, nameOf } from './token.ts'

/** How long the page waits for a bot's name, which it can do without: its ID shows beside it. */
const NAME_WAIT_MS = 1_000

export const botChoices = ({
  bots,
  storage,
  refreshTeam,
  bringToken,
}: {
  readonly bots: DurableObjectNamespace<AgentBroker>
  readonly storage: () => Promise<Pick<Storage, 'teamsToCheck' | 'managedBots'>>
  /** Read a bot's team from Discord again if it's stale (`team.ts`). */
  readonly refreshTeam: (botId: string) => Promise<void>
  /** Add a bot by its token, for someone who manages it (`token.ts`). */
  readonly bringToken: (person: Person, token: string) => Promise<Brought>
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
  add: async (person, token) => {
    const brought = await bringToken(person, token)
    return 'refused' in brought ? brought : { bot: { id: brought.botId, name: brought.name } }
  },
})
