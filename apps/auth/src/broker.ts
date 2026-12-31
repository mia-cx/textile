import type { RemoteAnswer, RemoteCall } from '@textile/discord-api/remote'
import type { RevisionTerms, TrustedRepository } from '@textile/storage'
import type { BotServer } from './servers.ts'

/** What central calls on a bot's `Bot` object in the broker (`apps/broker`). */
export interface AgentBroker {
  /** Check a token `personId` sent, a rate limit once they sent too many Discord hasn't accepted. */
  verifyAgent(botId: string, token: string, personId: string | undefined): RemoteAnswer
  /** A call as a token `personId` sent, checked first as `verifyAgent` does. */
  agent(botId: string, token: string, call: RemoteCall, personId: string | undefined): RemoteAnswer
  /** As `agent`, with the bot's stored token. Call it only for an agent `acting.ts` let through. */
  agentAsStored(botId: string, call: RemoteCall): RemoteAnswer
  setSecret(botId: string, name: string, value: string): void
  sealTerms(botId: string, workflowId: string, revision: number, terms: RevisionTerms): string
  sealRepository(botId: string, id: string, trusted: TrustedRepository): string
  openRepository(botId: string, id: string, seal: string): TrustedRepository | undefined
  turn(queue: string, holdMs: number): Disposable
  /** The bot's own Discord user, as its stored token reads it. */
  user(botId: string): unknown
  /** The bot's application, as its stored token reads it now, or why it can't. */
  readApplication(botId: string): RemoteAnswer
  /** As `readApplication`, throwing when it can't. */
  application(botId: string): unknown
  serversAmong(botId: string, guildIds: ReadonlyArray<string>): ReadonlyArray<string>
  server(botId: string, guildId: string, userId: string): BotServer | undefined
}

/** Where `Bot` objects live: beside storage, and Discord, as the broker places them. */
const BOT_LOCATION = 'enam'

/** The bot's `Bot` object. */
export const botOf = (bots: DurableObjectNamespace<AgentBroker>, botId: string) =>
  bots.get(bots.idFromName(botId), { locationHint: BOT_LOCATION })
