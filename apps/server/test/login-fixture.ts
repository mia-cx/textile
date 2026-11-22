import { loginConfig } from '../../../packages/login/test/fake-discord.ts'
import { createExecutor, type ExecutorOptions, type RelayConfig } from '../src/relay.ts'

export { discordOAuth, login } from '../../../packages/login/test/fake-discord.ts'

export const config: RelayConfig = {
  allowedHosts: ['relay.test'],
  allowedOrigins: ['https://relay.test'],
  login: loginConfig,
}

export const BOT_ID = '345678901234567890'

/** A bot token in Discord's shape: its first segment is the bot's ID in base64. */
export const botToken = (botId = BOT_ID, secret = 'private-bot-secret') =>
  `${Buffer.from(botId).toString('base64url')}.${secret}`

/** Run requests in this process, with Discord REST replaced by `restLayer`. */
export const executor = (
  restLayer?: ExecutorOptions['restLayer'],
  options: Omit<ExecutorOptions, 'rest' | 'restLayer'> = {},
) =>
  createExecutor({
    rest: { timeoutMs: 1000, retries: 0, maxRateLimitWaitMs: 1000 },
    ...(restLayer === undefined ? {} : { restLayer }),
    ...options,
  })
