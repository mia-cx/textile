import { communityConfig, createDiscordLogin, type WaitlistStore } from '@discord-mcp/login'
import { Config, ConfigProvider, Effect } from 'effect'

/** wrangler.jsonc's vars and secrets, under the names central reads them by. */
const SETTINGS = [
  'PUBLIC_BASE_URL',
  'DISCORD_OAUTH_CLIENT_ID',
  'DISCORD_OAUTH_CLIENT_SECRET',
  'OAUTH_ENCRYPTION_KEY',
  'DISCORD_OAUTH_ALLOWED_USER_IDS',
  'DISCORD_COMMUNITY_GUILD_ID',
  'DISCORD_COMMUNITY_BOT_TOKEN',
  'DISCORD_COMMUNITY_WAITLIST_ROLE_ID',
  'DISCORD_COMMUNITY_DEFAULT_ROLE_IDS',
] as const
/** Settings the Worker starts without. */
type OptionalSetting = 'DISCORD_COMMUNITY_DEFAULT_ROLE_IDS'

/** The part of Cloudflare's D1 binding the waitlist store uses. */
interface D1 {
  prepare(query: string): {
    bind(...values: Array<string | number | null>): { run(): Promise<unknown> }
  }
}

/**
 * The Worker's bindings. The allowlist is required: an empty list lets nobody in, and only Discord
 * user IDs are accepted, so the auth server never opens to every Discord account. `WAITLIST` is the
 * D1 database `migrations/` sets up.
 */
export type Env = {
  readonly [Setting in Exclude<(typeof SETTINGS)[number], OptionalSetting>]: string
} & { readonly [Setting in OptionalSetting]?: string } & {
  readonly WAITLIST: D1
}

/**
 * Saves a person on their first sign-in. A later one changes only their email, when Discord gives
 * a different one; one without an email keeps what's saved. D1 errors don't quote bound values.
 */
const d1Waitlist =
  (db: D1): WaitlistStore =>
  async (discordUserId, email) => {
    await db
      .prepare(
        `INSERT INTO waitlist (discord_user_id, email, signed_up_at) VALUES (?1, ?2, ?3)
        ON CONFLICT (discord_user_id) DO UPDATE SET email = coalesce(excluded.email, waitlist.email)`,
      )
      .bind(discordUserId, email, Date.now())
      .run()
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
      allowed:
        env.DISCORD_OAUTH_ALLOWED_USER_IDS === ''
          ? Config.succeed('')
          : Config.string('DISCORD_OAUTH_ALLOWED_USER_IDS'),
    })
    const community = yield* communityConfig
    return createDiscordLogin({
      ...settings,
      allowedUserIds: allowed
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
      ...(community === undefined ? {} : { community }),
      waitlistStore: d1Waitlist(env.WAITLIST),
      // biome-ignore lint/suspicious/noConsole: a Worker logs to the console, which Workers Logs collects.
      log: (message) => console.warn(message),
    })
  }).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: Object.fromEntries(SETTINGS.map((setting) => [setting, env[setting] ?? ''])),
        }),
      ),
    ),
    Effect.runSync,
  )

/**
 * One login per isolate, so concurrent sign-ins share the community bot's rate-limit queue. Cloudflare
 * can keep an isolate across a deployment that changes only bindings, so the login is rebuilt when any
 * setting or the D1 binding differs from the ones it was built from: a removed allowlist entry or a
 * rotated key applies on the next request. A bad setting throws on the first request that sees it,
 * and the logs name it.
 */
let current:
  | { readonly settings: string; readonly db: D1; readonly login: ReturnType<typeof loginFor> }
  | undefined

const loginOf = (env: Env) => {
  const settings = JSON.stringify(SETTINGS.map((setting) => env[setting]))
  if (current?.settings !== settings || current.db !== env.WAITLIST)
    current = { settings, db: env.WAITLIST, login: loginFor(env) }
  return current.login
}

/** The auth server: Textile's OAuth routes on `textile.cx`, beside the site that owns the rest. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (!PATHS.includes(pathname) && !pathname.startsWith(ISSUER_METADATA)) return notFound()
    return (await loginOf(env).fetch(request)) ?? notFound()
  },
}
