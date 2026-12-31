import { RelayError, savedBotToken } from './relay.ts'

const APPLICATION_URL = 'https://discord.com/api/v10/applications/@me'
const TIMEOUT_MS = 15_000

/** The bot a deploy goes to, and the token that proves it may. */
export interface Bot {
  readonly name: string
  readonly token: string
}

/**
 * The bot of application `applicationId`: the token in DISCORD_BOT_TOKEN, or else the saved one,
 * once Discord says it belongs to that application. Discord is asked directly, because Textile
 * brings a bot online as soon as it sees its token. Registered bots (#128) replace this function
 * with the application ID alone; nothing else in the CLI looks a token up.
 */
export const findBot = async (applicationId: string): Promise<Bot> => {
  const token = process.env.DISCORD_BOT_TOKEN?.trim() || (await savedBotToken())
  if (token === undefined) {
    throw new RelayError('No bot token. Set DISCORD_BOT_TOKEN, or save it in bot.env.')
  }
  const response = await fetch(APPLICATION_URL, {
    headers: { authorization: `Bot ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => undefined)
  if (response?.status === 401) {
    throw new RelayError('Discord refused the bot token. Copy a new one from the Developer Portal.')
  }
  if (!response?.ok) {
    throw new RelayError(
      `Couldn't ask Discord whose token this is (${response ? `HTTP ${response.status}` : 'no answer'}). Try again.`,
    )
  }
  const { id, name } = (await response.json()) as { readonly id: string; readonly name: string }
  if (id !== applicationId) {
    throw new RelayError(
      `The bot token belongs to ${name} (${id}), but textile.toml names application ${applicationId}.`,
    )
  }
  return { name, token }
}
