import { waitUntil } from 'cloudflare:workers'
import {
  type ClientGrantStore,
  communityConfig,
  createDiscordLogin,
  type InviteStore,
  OAUTH_PATHS,
  type WaitlistStore,
} from '@textile/login'
import { connectStorage, type Storage } from '@textile/storage'
import { Config, ConfigProvider, Effect } from 'effect'
import { type AgentBroker, botOf } from './broker.ts'
import { pastSignInLimit } from './callers.ts'
import { callRecorder, createCentral, type LocalTools, recordAgentCalls } from './central.ts'
import { botChoices } from './consent.ts'
import { createDashboard } from './dashboard.ts'
import { createRepositories } from './repositories.ts'
import { createServers } from './servers.ts'
import { teamRefresher } from './team.ts'
import { tokenReplacer } from './token.ts'
import { createUsage, type Usage } from './usage.ts'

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

/** The part of Cloudflare's D1 binding the waitlist store and its count use. */
interface D1 {
  prepare(query: string): {
    bind(...values: Array<string | number | null>): { run(): Promise<unknown> }
    first(column: string): Promise<unknown>
  }
}

/**
 * Central's settings, which turn on `/mcp`, `/voice`, and `/health/*`. Without `BOT_HOSTS`, those
 * paths answer 404.
 */
export interface CentralEnv {
  /**
   * Each bot host's name, exactly as the bot hosts' `BOT_HOSTS` lists it, mapped to the URL this
   * Worker reaches it at through the Cloudflare Tunnel.
   */
  readonly BOT_HOSTS?: Readonly<Record<string, string>>
  /** The secret bot hosts check central's requests by. Required with `BOT_HOSTS`. */
  readonly BOT_HOST_SECRET?: string
  /** The Cloudflare Access service token guarding the bot hosts' Tunnel hostnames. */
  readonly BOT_HOST_ACCESS_CLIENT_ID?: string
  readonly BOT_HOST_ACCESS_CLIENT_SECRET?: string
  /** Comma-separated browser origins, besides this one, that may call `/mcp` and `/voice`. */
  readonly ALLOWED_ORIGINS?: string
  /**
   * The storage Worker, where agent calls are recorded so bot hosts bring bots online, and each
   * client a person connects is kept, so they can revoke it.
   */
  readonly STORAGE?: Fetcher
  readonly STORAGE_SECRET?: string
  /**
   * Which MCP messages run here rather than on the bot host that owns the bot: `all`, every message
   * but a voice tool's call, through each bot's `Bot` object in `BOT`, and `BUNDLER` and `DISPATCH`
   * for scripts and workflows; `off`, or unset, none.
   */
  readonly TOOLS_ON_WORKER?: string
  /** The broker's `Bot` objects, one per bot. Required unless `TOOLS_ON_WORKER` is `off`. */
  readonly BOT?: DurableObjectNamespace<AgentBroker>
  /** The bundling Worker, and its secret. Required when `TOOLS_ON_WORKER` is `all`. */
  readonly BUNDLER?: Fetcher
  readonly BUNDLER_SECRET?: string
  /** The dispatch Worker, and its secret. Required when `TOOLS_ON_WORKER` is `all`. */
  readonly DISPATCH?: Fetcher
  readonly DISPATCH_SECRET?: string
  /** The dispatch Worker's hostname for Discord Activities, where it serves them. */
  readonly ACTIVITY_HOST?: string
}

/**
 * The Worker's bindings. The allowlist is required: an empty list lets nobody in, and only Discord
 * user IDs are accepted, so the auth server never opens to every Discord account. `WAITLIST` is the
 * D1 database `migrations/` sets up; without it, sign-in saves no emails.
 */
export type Env = {
  readonly [Setting in Exclude<(typeof SETTINGS)[number], OptionalSetting>]: string
} & { readonly [Setting in OptionalSetting]?: string } & {
  readonly WAITLIST?: D1
  /** How many sign-in requests one caller may make (`callers.ts`). */
  readonly SIGN_INS_PER_CALLER: RateLimit
  /** How often one person may ask for their servers, or change settings in one (`servers.ts`). */
  readonly SERVERS_PER_PERSON: RateLimit
  /** How many deploys of one GitHub repository may be refused before it waits (`repositories.ts`). */
  readonly REFUSED_PER_REPOSITORY: RateLimit
} & CentralEnv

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

const waitlistEntries = (db: D1) => async () =>
  Number(await db.prepare('SELECT count(*) AS entries FROM waitlist').first('entries'))

const ISSUER_METADATA = '/.well-known/oauth-authorization-server'
/** `/mcp`'s metadata, which only central serves. */
const RESOURCE_METADATA = '/.well-known/oauth-protected-resource'

const notFound = () => Response.json({ error: 'not_found' }, { status: 404 })

/** Operator-facing. Never receives a token. */
// biome-ignore lint/suspicious/noConsole: a Worker logs to the console, which Workers Logs collects.
const log = (message: string) => console.warn(message)

const csv = (value: string) =>
  value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)

/** Client grants kept in storage, beside what each agent did with them. */
const storedGrants = (storage: () => Promise<Storage>): ClientGrantStore => ({
  create: async (grant) => (await storage()).createClientGrant(grant),
  use: async (id, userId) => (await storage()).useClientGrant(id, userId),
})

const storedInvites = (storage: () => Promise<Storage>): InviteStore => ({
  joined: async (userId) => (await storage()).isInvited(userId),
  state: async (code) => (await storage()).inviteState(code),
  use: async (code, userId) => (await storage()).useInvite(code, userId),
})

/**
 * Reads each bot's team through its broker with its stored token, when it's stale. A read goes on
 * past the response of a page that stopped waiting for it, so the next one has it.
 */
const teamsFrom = (bots: DurableObjectNamespace<AgentBroker>, storage: () => Promise<Storage>) => {
  const refresh = teamRefresher(storage, async (botId) => botOf(bots, botId).application(botId))
  return (botId: string) => {
    const reading = refresh(botId)
    waitUntil(reading.catch(() => {}))
    return reading
  }
}

/**
 * The bots the confirm page offers, where agents may act as them without their tokens: central
 * with storage, running the tools itself.
 */
const choicesFor = (
  { BOT, BOT_HOST_SECRET, TOOLS_ON_WORKER = 'off' }: Env,
  storage: (() => Promise<Storage>) | undefined,
) =>
  storage === undefined || BOT === undefined || !BOT_HOST_SECRET || TOOLS_ON_WORKER === 'off'
    ? undefined
    : botChoices({
        bots: BOT,
        storage,
        refreshTeam: teamsFrom(BOT, storage),
        bringToken: tokenReplacer({
          bots: BOT,
          storage,
          record: callRecorder(storage, BOT_HOST_SECRET),
        }),
      })

const loginFor = (env: Env, storage: (() => Promise<Storage>) | undefined) =>
  Effect.gen(function* () {
    const bots = choicesFor(env, storage)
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
      allowedUserIds: csv(allowed),
      ...(community === undefined ? {} : { community }),
      ...(env.WAITLIST === undefined ? {} : { waitlistStore: d1Waitlist(env.WAITLIST) }),
      // Without storage, as where this only signs people in, no client has a grant to check, and
      // nobody can invite anyone.
      ...(storage === undefined
        ? {}
        : { grants: storedGrants(storage), invites: storedInvites(storage) }),
      ...(bots === undefined ? {} : { bots }),
      activityHost: env.ACTIVITY_HOST || undefined,
      log,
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
 * A storage connection made once and shared, then forgotten on failure, so the next call retries.
 * Kept alive when the request that made it is abandoned, whose promises would otherwise never
 * settle for the requests sharing it.
 */
const storageFor = (binding: Fetcher, secret: string) => {
  let connection: Promise<Storage> | undefined
  return () => {
    if (connection !== undefined) return connection
    const made = connectStorage({
      url: 'https://storage.internal/',
      secret,
      fetch: (request) => binding.fetch(request),
    })
    connection = made
    waitUntil(
      made.catch(() => {
        if (connection === made) connection = undefined
      }),
    )
    return made
  }
}

/**
 * Writes this Worker's allowlist to storage, where bot hosts and the broker check the people behind
 * open sockets against it and those who joined by invite. A failure is logged, and the list storage
 * has stays as it was.
 */
const allowlistSharer = (env: Env, storage: () => Promise<Storage>) => {
  let shared = false
  const share = async () => {
    try {
      await (await storage()).setAllowedUsers(csv(env.DISCORD_OAUTH_ALLOWED_USER_IDS))
      shared = true
    } catch (error) {
      log(`The allowlist did not reach storage: ${String(error)}`)
    }
  }
  return {
    share,
    /** The same, unless this isolate already did. */
    shareOnce: async () => {
      if (!shared) await share()
    },
  }
}

/** The bundling and dispatch Workers reached through bindings: their URLs only name the paths. */
const BUNDLER_URL = 'https://bundler.internal/'
const DISPATCH_URL = 'https://dispatch.internal/'

/**
 * The tools central runs itself, as `TOOLS_ON_WORKER` says. Loaded on first use, so an auth
 * server that runs none never evaluates the MCP server, the catalog, or their validators.
 */
const localToolsFor = (env: Env, storage: (() => Promise<Storage>) | undefined) => {
  const mode = env.TOOLS_ON_WORKER ?? 'off'
  if (mode === 'off') return undefined
  if (mode !== 'all') throw new Error('TOOLS_ON_WORKER must be "off" or "all".')
  const { BOT: bots, BUNDLER, BUNDLER_SECRET, DISPATCH, DISPATCH_SECRET } = env
  if (
    bots === undefined ||
    BUNDLER === undefined ||
    !BUNDLER_SECRET ||
    DISPATCH === undefined ||
    !DISPATCH_SECRET ||
    storage === undefined
  )
    throw new Error(
      'TOOLS_ON_WORKER is all, so BOT, BUNDLER, BUNDLER_SECRET, DISPATCH, DISPATCH_SECRET, and STORAGE must be set.',
    )
  const code = {
    storage,
    bundler: {
      url: BUNDLER_URL,
      secret: BUNDLER_SECRET,
      fetch: (request: Request) => BUNDLER.fetch(request),
    },
    dispatch: {
      url: DISPATCH_URL,
      secret: DISPATCH_SECRET,
      fetch: (request: Request) => DISPATCH.fetch(request),
    },
    activityHost: env.ACTIVITY_HOST || undefined,
    log,
  }
  let loaded: Promise<LocalTools> | undefined
  return {
    tools: () => {
      loaded ??= import('./tools.ts').then(({ localTools }) => localTools(bots, code))
      return loaded
    },
    /** The workflow manager the tools use, for the dashboard. */
    workflows: () =>
      import('./tools.ts').then(({ dashboardWorkflowsOn }) => dashboardWorkflowsOn(code, bots)),
  }
}

/** Central, when `BOT_HOSTS` names any bot host. A missing secret throws, and the logs name it. */
const centralFor = (
  env: Env,
  login: ReturnType<typeof loginFor>,
  storage: (() => Promise<Storage>) | undefined,
  allowlist: ReturnType<typeof allowlistSharer> | undefined,
  usage: Usage | undefined,
) => {
  const hosts = env.BOT_HOSTS ?? {}
  if (Object.keys(hosts).length === 0) return undefined
  if (!env.BOT_HOST_SECRET) throw new Error('BOT_HOSTS is set, so BOT_HOST_SECRET must be too.')
  const clientId = env.BOT_HOST_ACCESS_CLIENT_ID ?? ''
  const clientSecret = env.BOT_HOST_ACCESS_CLIENT_SECRET ?? ''
  if ((clientId === '') !== (clientSecret === ''))
    throw new Error('BOT_HOST_ACCESS_CLIENT_ID and BOT_HOST_ACCESS_CLIENT_SECRET go together.')
  if ((env.STORAGE === undefined) !== !env.STORAGE_SECRET)
    throw new Error('STORAGE and STORAGE_SECRET go together.')
  const local = localToolsFor(env, storage)
  const bots = env.BOT
  // Discord's record of who manages each bot, read through its broker with its stored token.
  const refreshTeam =
    storage !== undefined && bots !== undefined ? teamsFrom(bots, storage) : undefined
  const recordCall = storage === undefined ? undefined : callRecorder(storage, env.BOT_HOST_SECRET)
  // A deploy publishes and enables workflows, which only the tools here do.
  const repositories =
    storage !== undefined && bots !== undefined && local !== undefined
      ? createRepositories({
          publicBaseUrl: env.PUBLIC_BASE_URL,
          bots,
          storage,
          allowed: login.allowed,
          refusals: env.REFUSED_PER_REPOSITORY,
          log,
        })
      : undefined
  return createCentral({
    hosts,
    secret: env.BOT_HOST_SECRET,
    ...(clientId !== '' && { access: { clientId, clientSecret } }),
    allowedOrigins: [...csv(env.ALLOWED_ORIGINS ?? ''), new URL(env.PUBLIC_BASE_URL).origin],
    publicBaseUrl: env.PUBLIC_BASE_URL,
    authorize: login.authorize,
    shareAllowlist: allowlist?.shareOnce,
    ...(storage !== undefined &&
      recordCall !== undefined && {
        record: recordAgentCalls(storage, recordCall, log),
        refreshTeam,
      }),
    ...(storage !== undefined && {
      dashboard: createDashboard({
        storage,
        ...(bots !== undefined && { user: async (botId) => botOf(bots, botId).user(botId) }),
        workflows: local?.workflows,
        repositories,
        refreshTeam,
        usage,
        ...(bots !== undefined &&
          recordCall !== undefined && {
            bringToken: tokenReplacer({ bots, storage, record: recordCall }),
          }),
      }),
    }),
    ...(storage !== undefined &&
      bots !== undefined && {
        servers: createServers({
          storage,
          bots: {
            server: async (botId, guildId, userId) =>
              botOf(bots, botId).server(botId, guildId, userId),
            user: async (botId) => botOf(bots, botId).user(botId),
          },
          guilds: login.guilds,
          perPerson: env.SERVERS_PER_PERSON,
          log,
        }),
      }),
    ...(local !== undefined && { tools: local.tools }),
    repositories,
  })
}

/** Every binding that shapes the login or central, so a change rebuilds them. */
const KEYED = [
  ...SETTINGS,
  'BOT_HOSTS',
  'BOT_HOST_SECRET',
  'BOT_HOST_ACCESS_CLIENT_ID',
  'BOT_HOST_ACCESS_CLIENT_SECRET',
  'ALLOWED_ORIGINS',
  'STORAGE_SECRET',
  'TOOLS_ON_WORKER',
  'BUNDLER_SECRET',
  'DISPATCH_SECRET',
  'ACTIVITY_HOST',
] as const

/**
 * One login and central per isolate, so concurrent sign-ins share the community bot's rate-limit
 * queue and agent calls share a storage connection. Cloudflare can keep an isolate across a
 * deployment that changes only bindings, so both are rebuilt when any setting or binding differs
 * from the ones they were built from: a removed allowlist entry or a rotated key applies on the
 * next request. A bad setting throws on the first request that sees it, and the logs name it.
 */
let current:
  | {
      readonly settings: string
      readonly bindings: ReadonlyArray<unknown>
      readonly login: ReturnType<typeof loginFor>
      readonly central: ReturnType<typeof centralFor>
      readonly allowlist: ReturnType<typeof allowlistSharer> | undefined
      readonly usage: Usage | undefined
    }
  | undefined

/** The bindings the login and central are built from, compared by identity. */
const bindingsOf = (env: Env) => [
  env.WAITLIST,
  env.STORAGE,
  env.BOT,
  env.BUNDLER,
  env.DISPATCH,
  env.SERVERS_PER_PERSON,
  env.REFUSED_PER_REPOSITORY,
]

const servingOf = (env: Env) => {
  const settings = JSON.stringify(KEYED.map((setting) => env[setting]))
  const bindings = bindingsOf(env)
  if (
    current?.settings !== settings ||
    current.bindings.some((binding, at) => binding !== bindings[at])
  ) {
    const storage =
      env.STORAGE !== undefined && env.STORAGE_SECRET
        ? storageFor(env.STORAGE, env.STORAGE_SECRET)
        : undefined
    const login = loginFor(env, storage)
    const allowlist = storage === undefined ? undefined : allowlistSharer(env, storage)
    const usage =
      storage === undefined
        ? undefined
        : createUsage({
            storage,
            botToken: env.DISCORD_COMMUNITY_BOT_TOKEN,
            ...(env.WAITLIST !== undefined && { waitlistEntries: waitlistEntries(env.WAITLIST) }),
            log,
          })
    const central = centralFor(env, login, storage, allowlist, usage)
    current = { settings, bindings, login, central, allowlist, usage }
  }
  return current
}

/**
 * The auth server: Textile's OAuth routes, beside the site that owns the rest. With `BOT_HOSTS`, it
 * is central too: `/mcp`, its metadata, `/voice`, and `/health/*`.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { login, central } = servingOf(env)
    const answered = await central?.fetch(request, (promise) => ctx.waitUntil(promise))
    if (answered !== undefined) return answered
    const { pathname } = new URL(request.url)
    const served =
      OAUTH_PATHS.includes(pathname) ||
      pathname.startsWith(ISSUER_METADATA) ||
      (central !== undefined && pathname.startsWith(RESOURCE_METADATA))
    if (!served) return notFound()
    if (OAUTH_PATHS.includes(pathname) && request.method !== 'OPTIONS') {
      const refused = await pastSignInLimit(request, env.SIGN_INS_PER_CALLER)
      if (refused !== undefined) return refused
    }
    // Finished even if the browser goes away: sign-ins queue for the community bot behind each
    // other, and one dropped while joining the waitlist would never let the next one through.
    const answer = login.fetch(request)
    ctx.waitUntil(answer)
    return (await answer) ?? notFound()
  },
  /**
   * Each minute, so changing the allowlist reaches open sockets without anyone making a request, and
   * on the hour, so yesterday's totals are recorded soon after midnight. Neither throws, so neither
   * stops the other.
   */
  scheduled: async ({ scheduledTime }: ScheduledController, env: Env): Promise<void> => {
    const { allowlist, usage } = servingOf(env)
    await allowlist?.share()
    const at = new Date(scheduledTime)
    if (at.getUTCMinutes() === 0) await usage?.record(at)
  },
}
