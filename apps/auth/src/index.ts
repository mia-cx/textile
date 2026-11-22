import { communityConfig, createDiscordLogin } from '@discord-mcp/login'
import { Config, ConfigProvider, Effect } from 'effect'

/**
 * wrangler.jsonc's vars and secrets, under the names central reads them by. The allowlist is
 * required: an empty list lets nobody in, and only Discord user IDs are accepted, so the auth server
 * never opens to every Discord account.
 */
export type Env = {
  readonly PUBLIC_BASE_URL: string
  readonly DISCORD_OAUTH_CLIENT_ID: string
  readonly DISCORD_OAUTH_CLIENT_SECRET: string
  readonly OAUTH_ENCRYPTION_KEY: string
  readonly DISCORD_OAUTH_ALLOWED_USER_IDS: string
  readonly DISCORD_COMMUNITY_GUILD_ID: string
  readonly DISCORD_COMMUNITY_BOT_TOKEN: string
  readonly DISCORD_COMMUNITY_WAITLIST_ROLE_ID: string
}

/** What this Worker serves, as its production routes list it. `/mcp` and its metadata are central's. */
const PATHS = ['/register', '/authorize', '/token', '/auth/discord/callback']
const ISSUER_METADATA = '/.well-known/oauth-authorization-server'

const notFound = () => Response.json({ error: 'not_found' }, { status: 404 })

const loginFor = (env: Env) =>
  Effect.gen(function* () {
    const { allowed, ...settings } = yield* Config.all({
      publicBaseUrl: Config.string('PUBLIC_BASE_URL'),
      clientId: Config.string('DISCORD_OAUTH_CLIENT_ID'),
      clientSecret: Config.redacted('DISCORD_OAUTH_CLIENT_SECRET'),
      encryptionKey: Config.redacted('OAUTH_ENCRYPTION_KEY'),
      allowed: Config.string('DISCORD_OAUTH_ALLOWED_USER_IDS'),
    })
    const community = yield* communityConfig
    return createDiscordLogin({
      ...settings,
      allowedUserIds: allowed
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
      ...(community === undefined ? {} : { community }),
      // biome-ignore lint/suspicious/noConsole: a Worker logs to the console, which Workers Logs collects.
      log: (message) => console.warn(message),
    })
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))), Effect.runSync)

/**
 * One login per isolate, so concurrent sign-ins share the community bot's rate-limit queue. A bad
 * setting throws on the first request, and the logs name it.
 */
let login: ReturnType<typeof createDiscordLogin> | undefined

/** The auth server: Textile's OAuth routes on `textile.cx`, beside the site that owns the rest. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (!PATHS.includes(pathname) && !pathname.startsWith(ISSUER_METADATA)) return notFound()
    login ??= loginFor(env)
    return (await login.fetch(request)) ?? notFound()
  },
}
