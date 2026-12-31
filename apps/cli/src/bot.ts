import type { Target } from './config.ts'
import { type ActingAs, RelayError, savedBotToken } from './relay.ts'

const APPLICATION_URL = 'https://discord.com/api/v10/applications/@me'
const TIMEOUT_MS = 15_000

/** What every command that acts on a bot takes. */
export interface CommandOptions {
  /** The project's directory, whose textile.toml names the bot. */
  readonly directory: string
  /** The environment whose bot to act on, instead of the project's own. */
  readonly environment?: string | undefined
  /** Shows the person a line. */
  readonly print: (line: string) => void
}

/** The bot a command acts as. */
export interface Bot {
  /** What to call it when telling the person: its name, where that's known, and its environment. */
  readonly label: string
  readonly acting: ActingAs
}

/**
 * The bot a GitHub Actions deploy acts on, for the relay TEXTILE_URL names, or undefined where that
 * isn't set. The job proves which repository it runs for, so it needs no login and no bot token.
 */
const botFromGithub = ({ applicationId, suffix }: Target): Bot | undefined => {
  const relay = process.env.TEXTILE_URL?.trim()
  if (!relay) return undefined
  if (!URL.canParse(relay) || new URL(relay).protocol !== 'https:') {
    throw new RelayError("TEXTILE_URL must be the relay's MCP URL, which starts with https://.")
  }
  const resource = new URL('/mcp', relay).href
  const { GITHUB_REPOSITORY: repository = 'this repository' } = process.env
  return {
    label: `application ${applicationId}${suffix}, from ${repository}`,
    acting: { botId: applicationId, github: { resource, botId: applicationId } },
  }
}

/**
 * The bot of application `applicationId`. The login names the bots it may act as, so its ID is
 * enough, and Textile checks it. A token in DISCORD_BOT_TOKEN, or else a saved one, is sent instead,
 * once Discord says it belongs to that application. Discord is asked directly, because Textile
 * brings a bot online as soon as it sees its token. A saved token of another bot is left out, since
 * one is saved for every project on the computer; one set for this command is a mistake to report.
 */
export const findBot = async (target: Target): Promise<Bot> => {
  const fromGithub = botFromGithub(target)
  if (fromGithub !== undefined) return fromGithub
  const { applicationId, suffix } = target
  const byId: Bot = {
    label: `application ${applicationId}${suffix}`,
    acting: { botId: applicationId },
  }
  const given = process.env.DISCORD_BOT_TOKEN?.trim()
  const botToken = given || (await savedBotToken())
  if (botToken === undefined) return byId
  const response = await fetch(APPLICATION_URL, {
    headers: { authorization: `Bot ${botToken}` },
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
  if (id === applicationId) return { label: `${name} (${id})${suffix}`, acting: { botToken } }
  if (!given) return byId
  throw new RelayError(
    `The bot token belongs to ${name} (${id}), but textile.toml names application ${applicationId}${suffix}.`,
  )
}
