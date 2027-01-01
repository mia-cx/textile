/**
 * Textile's OAuth server: client registration, Discord sign-in, relay tokens, the allowlist, and
 * the waitlist join. The auth server Worker (apps/auth) serves its routes on Cloudflare; central
 * serves them too where it runs alone, and checks the relay tokens on `/mcp`. Everything here runs
 * in Node and in workerd with `nodejs_compat`.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  OAuthError,
  OAuthErrorCode,
  oauthMetadataResponse,
  verifyBearerToken,
} from '@modelcontextprotocol/server'
import { ConfigurationError, renderCause } from '@textile/core'
import { createRateLimiter, DiscordRest } from '@textile/discord-api/relay'
import { Config, Duration, Effect, Option, Redacted, Schema } from 'effect'
import { EncryptJWT, type JWTPayload, jwtDecrypt } from 'jose'
import { consentPage, noAccessPage, STYLE_HASH, unconfirmedPage, waitlistPage } from './pages.ts'

const FLOW_SECONDS = 600
const CODE_SECONDS = 60
const ACCESS_SECONDS = 7 * 24 * 3600
const CLIENT_SECONDS = 30 * 24 * 3600
// Each refresh issues a new envelope, so active logins never lapse; an idle one dies after this.
const REFRESH_SECONDS = 30 * 24 * 3600
const BODY_LIMIT = 16_384
/** The confirm page's answer carries the sealed grant, which lists every bot the page offered. */
const CONSENT_BODY_LIMIT = 65_536
/** What a login serves besides its metadata. The site alone asks `/invite`. */
export const OAUTH_PATHS = [
  '/register',
  '/authorize',
  '/token',
  '/auth/discord/callback',
  '/invite',
]
const random = () => randomBytes(32).toString('base64url')
const challenge = (value: string) => createHash('sha256').update(value).digest('base64url')
const now = () => Math.floor(Date.now() / 1000)
/** What the consent page calls a client that registered without a name. */
const DEFAULT_CLIENT_NAME = 'MCP client'
/**
 * What pages and the dashboard call a client: the name it registered on one line, without control or
 * invisible formatting characters, which could reorder or hide the text around it.
 */
const shownName = (name: unknown) =>
  (typeof name === 'string' && name.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()) ||
  DEFAULT_CLIENT_NAME
const text = (value: unknown) => {
  if (typeof value !== 'string' || value.length === 0) throw new Error('Missing value')
  return value
}

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
  scope: Schema.String,
  token_type: Schema.Literal('Bearer'),
})
const Authorization = Schema.Struct({
  application: Schema.Struct({ id: Schema.String }),
  user: Schema.Struct({
    id: Schema.String,
    bot: Schema.optional(Schema.Boolean),
    username: Schema.optional(Schema.String),
    global_name: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  scopes: Schema.Array(Schema.String),
  expires: Schema.String,
})
/**
 * Discord's `/users/@me`, as far as the waitlist reads it. `email` needs the `email` scope, and
 * `verified` says whether the person proved they own it.
 */
const Profile = Schema.Struct({
  email: Schema.optional(Schema.NullOr(Schema.String)),
  verified: Schema.optional(Schema.Boolean),
})
/** One of Discord's `/users/@me/guilds`, which needs the `guilds` scope, as far as anything reads it. */
const PersonGuild = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  icon: Schema.NullOr(Schema.String),
  owner: Schema.Boolean,
  /** The person's permissions there, as Discord's decimal bitfield. */
  permissions: Schema.String,
})
export type PersonGuild = typeof PersonGuild.Type
const Registration = Schema.Struct({
  redirect_uris: Schema.Array(Schema.String),
  client_name: Schema.optional(Schema.String),
  token_endpoint_auth_method: Schema.optional(Schema.Literal('none')),
  grant_types: Schema.optional(
    Schema.Array(Schema.Literals(['authorization_code', 'refresh_token'])),
  ),
  response_types: Schema.optional(Schema.Array(Schema.Literal('code'))),
})

const SNOWFLAKE = /^\d{17,21}$/
/**
 * Sign-in waits for the join, so the whole join, queueing and rate-limit waits included, gets this
 * long. Only short rate limits are waited out at all.
 */
const JOIN_DEADLINE_MS = 5_000
const COMMUNITY_REST = { timeoutMs: JOIN_DEADLINE_MS, retries: 0, maxRateLimitWaitMs: 2_000 }

/**
 * The Discord server that everyone who signs in joins, with the Waitlist role. Discord adds a member
 * only through the bot of the application that holds their `guilds.join` grant, so `botToken` is
 * the bot of the sign-in's own Discord application.
 */
export interface Community {
  readonly guildId: string
  readonly botToken: Redacted.Redacted<string>
  readonly waitlistRoleId: string
  /** Roles everyone who joins also gets, such as the server's dividers. Defaults to none. */
  readonly defaultRoleIds?: ReadonlyArray<string>
}

/**
 * The community settings: the three required ones turn joining on, and none leave it off.
 * `DISCORD_COMMUNITY_DEFAULT_ROLE_IDS` is optional and needs the other three. Partial settings or
 * malformed IDs fail startup.
 */
export const communityConfig = Effect.gen(function* () {
  const optional = (name: string) => Config.string(name).pipe(Config.withDefault(''))
  const guildId = yield* optional('DISCORD_COMMUNITY_GUILD_ID')
  const botToken = yield* Config.redacted('DISCORD_COMMUNITY_BOT_TOKEN').pipe(
    Config.withDefault(Redacted.make('')),
  )
  const waitlistRoleId = yield* optional('DISCORD_COMMUNITY_WAITLIST_ROLE_ID')
  const defaultRoleIds = (yield* optional('DISCORD_COMMUNITY_DEFAULT_ROLE_IDS'))
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
  const settings = {
    DISCORD_COMMUNITY_GUILD_ID: guildId,
    DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(botToken),
    DISCORD_COMMUNITY_WAITLIST_ROLE_ID: waitlistRoleId,
  }
  const missing = Object.entries(settings).filter(([, value]) => value === '')
  if (missing.length === Object.keys(settings).length && defaultRoleIds.length === 0)
    return undefined
  if (missing.length > 0)
    return yield* Effect.fail(
      new ConfigurationError({
        variable: missing.map(([name]) => name).join(', '),
        message:
          'Set DISCORD_COMMUNITY_GUILD_ID, DISCORD_COMMUNITY_BOT_TOKEN, and DISCORD_COMMUNITY_WAITLIST_ROLE_ID together, or none of them. DISCORD_COMMUNITY_DEFAULT_ROLE_IDS needs all three.',
      }),
    )
  for (const [variable, ids] of [
    ['DISCORD_COMMUNITY_GUILD_ID', [guildId]],
    ['DISCORD_COMMUNITY_WAITLIST_ROLE_ID', [waitlistRoleId]],
    ['DISCORD_COMMUNITY_DEFAULT_ROLE_IDS', defaultRoleIds],
  ] as const)
    if (!ids.every((id) => SNOWFLAKE.test(id)))
      return yield* Effect.fail(
        new ConfigurationError({ variable, message: `${variable} must be Discord IDs.` }),
      )
  return { guildId, botToken, waitlistRoleId, defaultRoleIds } satisfies Community
})

/**
 * Saves someone who signed in to the waitlist, with the email Discord gave, or null when it gave
 * none, so Textile can email them once when they get access. Called on every sign-in, allowed or
 * not. Its errors must never carry the email: sign-in logs them.
 */
export type WaitlistStore = (discordUserId: string, email: string | null) => Promise<void>

/** A client a person consented to, whose ID every credential issued for that consent carries. */
export interface ClientGrant {
  readonly id: string
  readonly userId: string
  readonly clientId: string
  readonly clientName: string
  /** The bots the person let it act as, by application ID. */
  readonly bots: ReadonlyArray<string>
}

/** A bot the confirm page offers: its application ID, and its name when Discord gave one. */
const OfferedBot = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) })
export type OfferedBot = typeof OfferedBot.Type

/** Someone signed in with Discord. */
export interface Person {
  /** Their Discord user ID. */
  readonly id: string
  /** Their Discord username, when Discord gave one. */
  readonly username: string | undefined
}

/** A person's bots, for the confirm page to offer. */
export interface BotChoices {
  /** The bots Discord names `userId` as managing. */
  readonly of: (userId: string) => Promise<ReadonlyArray<OfferedBot>>
  /** Store a bot's token, once Discord says `person` manages it, or say why not. */
  readonly add: (
    person: Person,
    token: string,
  ) => Promise<{ readonly bot: OfferedBot } | { readonly refused: string }>
}

/** Where client grants are kept, so a person can see the clients they connected and revoke one. */
export interface ClientGrantStore {
  /** Record a consent. One already recorded stays as it is, revoked or not. */
  readonly create: (grant: ClientGrant) => Promise<void>
  /** Whether grant `id` is `userId`'s and not revoked. Records its use. */
  readonly use: (id: string, userId: string) => Promise<boolean>
}

/** Where invites are kept, and who joined by one. */
export interface InviteStore {
  /** Whether `userId` joined by invite and wasn't removed since. */
  readonly joined: (userId: string) => Promise<boolean>
  /** Whether the link `code` lets someone new in, and why not. */
  readonly state: (code: string) => Promise<string>
  /** Let `userId` in by the link `code`, once. Resolves whether they are in by invite now. */
  readonly use: (code: string, userId: string) => Promise<boolean>
}

export interface LoginConfig {
  readonly publicBaseUrl: string
  readonly clientId: string
  readonly clientSecret: Redacted.Redacted<string>
  /** A stable, random 32-byte base64 key. Rotation invalidates all issued credentials. */
  readonly encryptionKey: Redacted.Redacted<string>
  /** Undefined allows any human; an empty list denies everyone. Checked on every request. */
  readonly allowedUserIds?: ReadonlyArray<string>
  /** Set, people that list doesn't name can join by invite. */
  readonly invites?: InviteStore
  /** Set, sign-in asks for `guilds.join` and adds everyone to this server's waitlist. */
  readonly community?: Community
  /** Set, sign-in asks for `email` and saves everyone who signs in here. Unset, it saves nothing. */
  readonly waitlistStore?: WaitlistStore
  /**
   * Set, each consent is recorded here, and every request, refresh, and code redemption by its
   * client is checked against it. A credential with no grant, from before grants or a login without
   * them, is refused, so its client signs in again. The site's own session has none and is let by.
   */
  readonly grants?: ClientGrantStore
  /**
   * Set, with `grants`, the confirm page lets the person choose which of their bots the client may
   * act as, and add one. Unset, a client acts only as bots whose tokens it holds.
   */
  readonly bots?: BotChoices
  /** The hostname workflows' Discord Activities are served on, which no client may send codes to. */
  readonly activityHost?: string | undefined
  /** Reports failures sign-in carries on through, such as a failed join. Defaults to stderr. */
  readonly log?: (message: string) => void
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      ...headers,
    },
  })

class DiscordUnavailable extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter: string,
  ) {
    super('Discord unavailable')
  }
}
class DiscordAccessDenied extends Error {}
/**
 * A client grant or an invite couldn't be read, so nobody knows whether to let the person in: worth
 * a retry, and no reason to sign in again.
 */
class StorageUnavailable extends Error {}
/** 503 for a `StorageUnavailable`, as `/mcp` and the OAuth routes answer it. */
const storageUnavailable = () =>
  json(503, { error: 'temporarily_unavailable' }, { 'retry-after': '1' })
const LOOPBACK = ['127.0.0.1', '[::1]', 'localhost']
/** Whether `url` is on `host` or below it. A trailing dot names the same host. */
const isWithin = (url: URL, host: string) =>
  `.${url.hostname.replace(/\.$/, '')}`.endsWith(`.${host}`)
const safeRedirect = (value: string) => {
  const url = new URL(value)
  const loopback = LOOPBACK.includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.hash ||
    value.length > 2048
  )
    throw new Error('Invalid redirect URI')
  return value
}

/** Read untrusted OAuth bodies with a byte limit, including chunked requests. */
const readBody = async (request: Request, limit = BODY_LIMIT) => {
  const reader = request.body?.getReader()
  if (reader === undefined) throw new Error('Missing body')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks).toString('utf8')
      size += chunk.value.byteLength
      if (size > limit) throw new Error('Body too large')
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

/**
 * Discord-backed OAuth issuer and resource gate. A bot's token enters it only when a person adds
 * the bot on the confirm page: it goes straight to `config.bots`, and into no page, envelope, or log.
 * Login state and Discord grants travel in purpose-bound AES-GCM envelopes, not a database.
 * Authorization codes and refresh envelopes both enclose Discord's rotating refresh token, so
 * Discord rejects any replay, whichever replica receives it. No login state lives in memory.
 * `discordFetch` is the external network seam, shared by login and per-request revocation checks.
 */
export const createDiscordLogin = (
  config: LoginConfig,
  discordFetch: typeof fetch = fetch,
): {
  authorize: (request: Request) => Promise<AuthInfo | Response>
  allowed: (userId: string) => Promise<boolean>
  guilds: (request: Request) => Promise<ReadonlyArray<PersonGuild> | undefined>
  fetch: (request: Request) => Promise<Response | undefined>
} => {
  if (config.allowedUserIds?.some((id) => !SNOWFLAKE.test(id))) {
    throw new Error('DISCORD_OAUTH_ALLOWED_USER_IDS must contain Discord user IDs.')
  }
  const allowedUsers =
    config.allowedUserIds === undefined ? undefined : new Set(config.allowedUserIds)
  const base = new URL(config.publicBaseUrl)
  if (base.pathname !== '/' || base.search || base.hash || base.username || base.password) {
    throw new Error('PUBLIC_BASE_URL must be an origin, without a path or credentials.')
  }
  const local = LOOPBACK.includes(base.hostname)
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) {
    throw new Error('PUBLIC_BASE_URL must use HTTPS outside loopback.')
  }
  const issuer = base.origin
  const resource = `${issuer}/mcp`
  const callback = `${issuer}/auth/discord/callback`
  /** The site's own sign-in callback (apps/web), on the issuer's origin. It skips consent. */
  const firstPartyRedirect = `${issuer}/auth/callback`
  /**
   * Whether `redirect` is on Textile's own hosts, which only the site's callback may be: workflows
   * answer requests there too, and the confirm page would show Textile's address for them. On
   * loopback, another port is another program, such as the client.
   */
  const isOurs = (redirect: string) => {
    if (redirect === firstPartyRedirect) return false
    const url = new URL(redirect)
    return (
      (local ? url.origin === issuer : isWithin(url, base.hostname)) ||
      (config.activityHost !== undefined && isWithin(url, config.activityHost))
    )
  }
  const metadataUrl = `${issuer}/.well-known/oauth-protected-resource/mcp`
  const key = Buffer.from(Redacted.value(config.encryptionKey), 'base64')
  if (key.length !== 32) throw new Error('OAUTH_ENCRYPTION_KEY must encode 32 random bytes.')
  const cookieName = base.protocol === 'https:' ? '__Host-discord-mcp-login' : 'discord-mcp-login'
  const cookie = (nonce: string, age = FLOW_SECONDS) =>
    `${cookieName}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${base.protocol === 'https:' ? '; Secure' : ''}`
  const seal = (kind: string, claims: JWTPayload, lifetime: number) =>
    new EncryptJWT(claims)
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: `discord-mcp-${kind}+jwt` })
      .setIssuer(issuer)
      .setAudience(kind === 'access' ? resource : `${issuer}/${kind}`)
      .setIssuedAt()
      .setExpirationTime(now() + lifetime)
      .setJti(random())
      .encrypt(key)
  const open = async (kind: string, token: string) => {
    const { payload } = await jwtDecrypt(token, key, {
      issuer,
      audience: kind === 'access' ? resource : `${issuer}/${kind}`,
      typ: `discord-mcp-${kind}+jwt`,
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
      requiredClaims: ['exp', 'iat', 'jti'],
    })
    return payload
  }
  const checkBrowser = (request: Request, claims: JWTPayload) => {
    const nonce = request.headers
      .get('cookie')
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1)
    if (nonce === undefined || nonce !== claims.nonce) throw new Error('Wrong browser state')
  }
  const discordJson = async (path: string, init: RequestInit = {}) => {
    // No answer, or half of one, is an outage too, and no reason to sign in again.
    const unanswered = () => {
      throw new DiscordUnavailable(502, '1')
    }
    const response = await discordFetch(`https://discord.com/api/v10${path}`, {
      ...init,
      // workerd refuses `redirect: 'error'`. Discord's API never redirects, so a 3xx is an outage.
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    }).catch(unanswered)
    if (response.status === 401 || response.status === 400) {
      throw new OAuthError(
        OAuthErrorCode.InvalidToken,
        'Discord authorization expired or was revoked.',
      )
    }
    if (!response.ok)
      throw new DiscordUnavailable(
        response.status === 429 ? 429 : 502,
        /^\d+$/.test(response.headers.get('retry-after') ?? '')
          ? (response.headers.get('retry-after') ?? '1')
          : '1',
      )
    return (response.json() as Promise<unknown>).catch(unanswered)
  }
  /** The Discord user a valid grant for this application belongs to, allowed or not. */
  const discordUser = async (token: string, subject?: string) => {
    const auth = Schema.decodeUnknownSync(Authorization)(
      await discordJson('/oauth2/@me', {
        headers: { authorization: `Bearer ${token}` },
      }),
    )
    if (
      auth.application.id !== config.clientId ||
      !auth.scopes.includes('identify') ||
      auth.user.bot === true ||
      !/^\d+$/.test(auth.user.id) ||
      !Number.isFinite(Date.parse(auth.expires)) ||
      Date.parse(auth.expires) <= Date.now() ||
      (subject !== undefined && auth.user.id !== subject)
    )
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid Discord authorization.')
    return auth.user
  }
  const log = config.log ?? ((message: string) => process.stderr.write(`${message}\n`))
  const reason = (error: unknown) => (error instanceof Error ? error.message : 'unknown error')
  /** What storage answers to `asked`. Fails closed when it can't be read, as `StorageUnavailable`. */
  const fromStorage = async <Answer>(doing: string, asked: Promise<Answer>) => {
    try {
      return await asked
    } catch (error) {
      log(`Couldn't ${doing}: ${reason(error)}`)
      throw new StorageUnavailable()
    }
  }
  /**
   * Whether a person has access: the allowlist names them, or they joined by invite. The list comes
   * first, so nobody on it waits for storage or is kept out while it's down.
   */
  const allowed = async (userId: string) => {
    if (allowedUsers === undefined || allowedUsers.has(userId)) return true
    if (config.invites === undefined) return false
    return fromStorage('check who joined by invite', config.invites.joined(userId))
  }
  const checkAllowed = async (userId: string) => {
    if (!(await allowed(userId)))
      throw new DiscordAccessDenied('Your Discord account is not allowed to use this relay.')
  }
  /**
   * Adds the person to the community server with the Waitlist role and the default roles, as the
   * community bot. Resolves to whether they now hold them all. A failure is logged without
   * credentials and never thrown, so it can't block a sign-in.
   */
  const waitlist = (community: Community) => {
    // One limiter for the community bot, so concurrent sign-ins queue in its rate-limit buckets.
    const rest = DiscordRest.shared(
      community.botToken,
      createRateLimiter(COMMUNITY_REST, discordFetch),
    )
    const defaultRoles = community.defaultRoleIds ?? []
    return async (userId: string, tokens: typeof TokenResponse.Type) => {
      if (!tokens.scope.split(' ').includes('guilds.join')) {
        log(
          `Discord user ${userId} signed in without the guilds.join scope; not added to the waitlist.`,
        )
        return false
      }
      const deadline = Date.now() + JOIN_DEADLINE_MS
      const member = `/guilds/${community.guildId}/members/${userId}` as const
      const addRole = (role: string) =>
        Effect.flatMap(DiscordRest, (discord) =>
          discord.request({
            method: 'PUT',
            route: `${member}/roles/${role}`,
            operationFamily: 'waitlist',
          }),
        )
      // Within what's left of the deadline. Interrupting at the deadline cancels the requests still
      // queued or waiting to retry.
      const run = <A, E>(effect: Effect.Effect<A, E, DiscordRest>) =>
        Effect.runPromiseExit(
          effect.pipe(
            Effect.provide(rest),
            Effect.timeoutOption(Duration.millis(Math.max(0, deadline - Date.now()))),
          ),
        )
      // The waitlist role alone decides the outcome; the default roles are extra, and added
      // after it, so one Discord refuses, such as a divider moved above the bot's role, can't
      // keep anyone off the waitlist.
      const joined = await run(
        Effect.gen(function* () {
          const discord = yield* DiscordRest
          const added = yield* discord.request({
            method: 'PUT',
            route: member,
            body: { access_token: tokens.access_token, roles: [community.waitlistRoleId] },
            operationFamily: 'waitlist',
          })
          // 201 returns the new member, with the role. 204, with an empty body, means they were
          // already in the server, and Discord ignores `roles`, so the role is added on its own.
          // Adding a role they already hold changes nothing.
          if (added instanceof ArrayBuffer) yield* addRole(community.waitlistRoleId)
        }),
      )
      if (joined._tag === 'Success' && Option.isSome(joined.value)) {
        if (defaultRoles.length > 0) {
          const extras = await run(Effect.forEach(defaultRoles, addRole, { discard: true }))
          if (extras._tag === 'Failure' || Option.isNone(extras.value))
            log(`Added Discord user ${userId} to the waitlist, but not all of its default roles.`)
        }
        return true
      }
      if (joined._tag === 'Success') {
        log(
          `Couldn't add Discord user ${userId} to the waitlist: Discord didn't finish within ${JOIN_DEADLINE_MS} ms.`,
        )
        return false
      }
      const error = renderCause(joined.cause)
      log(
        `Couldn't add Discord user ${userId} to the waitlist: ${error.code}${error.httpStatus === undefined ? '' : ` ${error.httpStatus}`}: ${error.message}`,
      )
      return false
    }
  }
  const joinWaitlist = config.community && waitlist(config.community)
  /**
   * The person's verified email, or null when the grant has no `email` scope, Discord hasn't
   * verified the address, or Discord's profile lookup fails. The failure is logged with a fixed
   * reason: a parse error can quote the profile itself.
   */
  const emailOf = async (userId: string, tokens: typeof TokenResponse.Type) => {
    if (!tokens.scope.split(' ').includes('email')) return null
    try {
      const profile = Schema.decodeUnknownOption(Profile)(
        await discordJson('/users/@me', {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        }),
      )
      // An unverified address may be someone else's, who never asked for Textile's email.
      const { email, verified } = Option.getOrElse(profile, () => ({
        email: null,
        verified: false,
      }))
      return verified === true ? (email ?? null) : null
    } catch {
      log(`Couldn't read Discord user ${userId}'s email; saving them to the waitlist without one.`)
      return null
    }
  }
  /**
   * Saves the person to the waitlist store, with their email when Discord gives it. Like the join,
   * a failure is logged, without the email or credentials, and never thrown.
   */
  const save =
    (store: WaitlistStore) => async (userId: string, tokens: typeof TokenResponse.Type) => {
      try {
        await store(userId, await emailOf(userId, tokens))
      } catch (error) {
        log(
          `Couldn't save Discord user ${userId} to the waitlist store: ${error instanceof Error ? error.message : 'unknown error'}`,
        )
      }
    }
  const saveToWaitlist = config.waitlistStore && save(config.waitlistStore)
  const discordScope = [
    'identify',
    ...(joinWaitlist === undefined ? [] : ['guilds.join']),
    ...(saveToWaitlist === undefined ? [] : ['email']),
  ].join(' ')
  const exchange = async (parameters: Record<string, string>) => {
    const tokens = Schema.decodeUnknownSync(TokenResponse)(
      await discordJson('/oauth2/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          ...parameters,
          client_id: config.clientId,
          client_secret: Redacted.value(config.clientSecret),
        }),
      }),
    )
    if (!tokens.scope.split(' ').includes('identify') || tokens.expires_in <= 0) {
      throw new Error('Missing identify scope')
    }
    return tokens
  }
  /**
   * What a credential's claims say it was issued for: a consent, by its grant's ID, or the site's
   * own sign-in. Copied from the code onto both tokens, and from each refresh token onto the next.
   */
  const issuedFor = ({ site, grantId }: JWTPayload) => (site === true ? { site } : { grantId })
  /** Refuses a client's credential unless its grant stands. */
  const checkGrant = async (claims: JWTPayload) => {
    if (config.grants === undefined || claims.site === true) return
    const stands =
      typeof claims.grantId === 'string' &&
      (await fromStorage(
        'check a client grant',
        config.grants.use(claims.grantId, text(claims.sub)),
      ))
    if (!stands) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Log in with Discord again.')
  }
  /**
   * Rotates the Discord refresh token sealed in `claims`, a code's or a relay refresh token's, and
   * issues the client its next tokens. Rotating spends it, so everything that can refuse or fail
   * comes first, and nothing asks Discord again before the client has the new one. Who it belongs to
   * was checked before it was sealed, and Discord is asked again on each request.
   */
  const rotate = async (clientId: string, claims: JWTPayload) => {
    const subject = text(claims.sub)
    await checkGrant(claims)
    await checkAllowed(subject)
    const tokens = await exchange({
      grant_type: 'refresh_token',
      refresh_token: text(claims.discordRefresh),
    })
    const expiresIn = Math.min(ACCESS_SECONDS, Math.floor(tokens.expires_in))
    return json(200, {
      access_token: await seal(
        'access',
        {
          sub: subject,
          clientId,
          discordToken: tokens.access_token,
          guilds: tokens.scope.split(' ').includes('guilds'),
          ...issuedFor(claims),
        },
        expiresIn,
      ),
      refresh_token: await seal(
        'refresh',
        { sub: subject, clientId, discordRefresh: tokens.refresh_token, ...issuedFor(claims) },
        REFRESH_SECONDS,
      ),
      token_type: 'Bearer',
      expires_in: expiresIn,
      scope: 'mcp',
    })
  }
  const bearerOptions = {
    expectedResource: new URL(resource),
    requiredScopes: ['mcp'],
    resourceMetadataUrl: metadataUrl,
    verifier: {
      verifyAccessToken: async (token: string) => {
        let claims: JWTPayload
        try {
          claims = await open('access', token)
        } catch {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Log in with Discord again.')
        }
        await checkGrant(claims)
        const { id: subject, username } = await discordUser(
          text(claims.discordToken),
          text(claims.sub),
        )
        await checkAllowed(subject)
        return {
          token,
          clientId: text(claims.clientId),
          scopes: ['mcp'],
          expiresAt: claims.exp ?? 0,
          resource: new URL(resource),
          extra: { discordUserId: subject, username, ...issuedFor(claims) },
        }
      },
    },
  }
  const metadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp'],
    authorization_response_iss_parameter_supported: true,
  }
  const register = async (request: Request) => {
    const client = Schema.decodeUnknownSync(Registration)(JSON.parse(await readBody(request)))
    if (
      client.redirect_uris.length < 1 ||
      client.redirect_uris.length > 10 ||
      (client.client_name?.length ?? 0) > 100
    )
      throw new Error('Invalid client metadata')
    const redirects = client.redirect_uris.map(safeRedirect)
    if (redirects.some(isOurs)) throw new Error('Redirect on our own host')
    if (JSON.stringify(redirects).length > 2048) throw new Error('Client redirects too large')
    return json(201, {
      ...client,
      client_id: await seal(
        'client',
        { redirects, name: client.client_name || DEFAULT_CLIENT_NAME },
        CLIENT_SECONDS,
      ),
      client_id_issued_at: now(),
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    })
  }

  const authorizeStart = async (request: Request) => {
    const url = new URL(request.url)
    const params = url.searchParams
    const clientId = text(params.get('client_id'))
    const client = await open('client', clientId)
    const redirect = text(params.get('redirect_uri'))
    if (
      !Array.isArray(client.redirects) ||
      !client.redirects.includes(redirect) ||
      // Checked again, for a client that registered before this was.
      isOurs(redirect) ||
      params.get('response_type') !== 'code' ||
      params.get('code_challenge_method') !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(params.get('code_challenge') ?? '') ||
      params.get('resource') !== resource ||
      !['mcp', null].includes(params.get('scope')) ||
      (params.get('state')?.length ?? 0) > 1024
    )
      throw new Error('Invalid authorization request')
    const nonce = random()
    const discordVerifier = random()
    // Sealed as `prompt`, not the `flow` that earlier versions sealed only after consent, so an
    // older version can't open this pre-consent state and issue a code without asking.
    const flow = await seal(
      'prompt',
      {
        clientId,
        clientName: shownName(client.name),
        redirect,
        state: params.get('state') ?? '',
        challenge: params.get('code_challenge'),
        nonce,
        discordVerifier,
        // The site says its person came by an invite, never which: this URL can be anyone's making,
        // so the invite itself comes with the code, from the browser that opened the link.
        invited: redirect === firstPartyRedirect && params.has('invited'),
      },
      FLOW_SECONDS,
    )
    // Every sign-in goes straight to Discord. The cookie binds the flow to this browser, so only
    // the browser that started it can finish it.
    const destination = new URL('https://discord.com/oauth2/authorize')
    destination.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: callback,
      response_type: 'code',
      // Only the site lists the person's servers, so no agent's sign-in asks to see them.
      scope: redirect === firstPartyRedirect ? `${discordScope} guilds` : discordScope,
      state: flow,
      prompt: 'consent',
      code_challenge: challenge(discordVerifier),
      code_challenge_method: 'S256',
    }).toString()
    return new Response(null, {
      status: 302,
      headers: {
        location: destination.href,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': cookie(nonce),
      },
    })
  }

  /** The client's redirect URI with `params`, its state, and the issuer. */
  const clientUrl = (grant: JWTPayload, params: Record<string, string>) => {
    const destination = new URL(text(grant.redirect))
    for (const [name, value] of Object.entries(params)) destination.searchParams.set(name, value)
    destination.searchParams.set('state', String(grant.state))
    destination.searchParams.set('iss', issuer)
    return destination.href
  }
  /** Sends the browser back to the client, ending the sign-in. */
  const toClient = (grant: JWTPayload, params: Record<string, string>) =>
    new Response(null, {
      status: 302,
      headers: {
        location: clientUrl(grant, params),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': cookie('', 0),
      },
    })
  /**
   * One of `pages.ts`'s pages. Nothing loads from outside it, and its forms may submit only to
   * `formAction`. `setCookie` keeps or clears the browser binding.
   */
  const htmlPage = (html: string, formAction: string, setCookie: string) =>
    new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // no-referrer also strips Origin from a browser's form POST, breaking the CSRF check.
        'referrer-policy': 'same-origin',
        'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; img-src data:; font-src data:; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
        'set-cookie': setCookie,
      },
    })
  /**
   * The authorization code for a confirmed grant: single-use, as it encloses Discord's refresh token.
   * One for the site's own callback is marked as the site's, since nobody consented to a client.
   */
  const codeFor = async (grant: JWTPayload) => ({
    code: await seal(
      'code',
      {
        clientId: grant.clientId,
        redirect: grant.redirect,
        challenge: grant.challenge,
        sub: text(grant.sub),
        discordRefresh: grant.discordRefresh,
        ...issuedFor({ site: grant.redirect === firstPartyRedirect, grantId: grant.grantId }),
      },
      CODE_SECONDS,
    ),
  })

  const discordCallback = async (request: Request) => {
    const url = new URL(request.url)
    const flow = await open('prompt', text(url.searchParams.get('state')))
    checkBrowser(request, flow)
    if (url.searchParams.get('iss') !== 'https://discord.com') throw new Error('Wrong issuer')
    if (url.searchParams.has('error')) return toClient(flow, { error: 'access_denied' })
    // This browser and Discord are checked, so from here a failure goes back to the client, which
    // can start over, rather than leaving the person on an error page.
    let tokens: typeof TokenResponse.Type
    let user: Awaited<ReturnType<typeof discordUser>>
    let joined: boolean
    let access: boolean
    try {
      tokens = await exchange({
        grant_type: 'authorization_code',
        code: text(url.searchParams.get('code')),
        redirect_uri: callback,
        code_verifier: text(flow.discordVerifier),
      })
      user = await discordUser(tokens.access_token)
      // Everyone who signs in joins the waitlist, allowed or not, so it happens before the check.
      ;[joined] = await Promise.all([
        joinWaitlist?.(user.id, tokens) ?? false,
        saveToWaitlist?.(user.id, tokens),
      ])
      access = await allowed(user.id)
    } catch (error) {
      const outage = error instanceof DiscordUnavailable || error instanceof StorageUnavailable
      return toClient(flow, { error: outage ? 'temporarily_unavailable' : 'server_error' })
    }
    const name = user.global_name ?? user.username
    // Someone with an invite gets a code all the same, which redeems only with an invite that lets them in.
    if (!access && flow.invited !== true) {
      // Tells the client when this denial put the person on the waitlist, in the community server.
      const denied = { error: 'access_denied', ...(joined ? { waitlist: 'joined' } : {}) }
      // The site says so on its own access page; any other client's person hears it here first.
      if (flow.redirect === firstPartyRedirect) return toClient(flow, denied)
      const sign = { client: text(flow.clientName), user: name, back: clientUrl(flow, denied) }
      // A failed join doesn't mean they're off the waitlist: they may have joined on an earlier
      // sign-in, so that page says it couldn't confirm rather than asking them to join.
      const page =
        config.community === undefined
          ? noAccessPage(sign)
          : joined
            ? waitlistPage({
                ...sign,
                server: `https://discord.com/channels/${config.community.guildId}`,
              })
            : unconfirmedPage(sign)
      return htmlPage(page, "'none'", cookie('', 0))
    }
    const grant = {
      clientId: flow.clientId,
      redirect: flow.redirect,
      state: flow.state,
      challenge: flow.challenge,
      nonce: flow.nonce,
      sub: user.id,
      user: name,
      username: user.username,
      discordRefresh: tokens.refresh_token,
      clientName: flow.clientName,
      // Named now, so answering one page twice is one consent.
      grantId: randomUUID(),
    }
    // The site gets its code at once. Its callback is on this origin, so a code sent there reaches
    // only the site, which redeems it only for a sign-in this browser started there: it checks the
    // state against its own sealed cookie, and the code is bound to the PKCE challenge, whose
    // verifier only the site holds. A third party that registers this callback gets nothing.
    if (flow.redirect === firstPartyRedirect) return toClient(grant, await codeFor(grant))
    // Any other client waits for the person to confirm it by name. Discord's own screen names only
    // Textile's Discord application, never the client that registered here, so without this step
    // any client could collect a relay credential for whoever opens its link. The pending grant is
    // sealed into the page, and only this browser's cookie, on a same-origin POST, can confirm it.
    // None starts ticked, not even an only one: a client gets no bot the person didn't choose for it.
    return confirmPage(grant, await offeredTo(user.id), [])
  }

  /** The person's bots, or none while they can't be read: they can still add one, or go on. */
  const offeredTo = async (userId: string): Promise<ReadonlyArray<OfferedBot>> => {
    try {
      return (await config.bots?.of(userId)) ?? []
    } catch (error) {
      log(`Couldn't list the bots of Discord user ${userId}: ${reason(error)}`)
      return []
    }
  }

  /**
   * The confirm page for the pending `grant`, offering `offered` with those in `picked` ticked.
   * What it offers is sealed with the grant, so an answer can't name a bot the page didn't show.
   */
  const confirmPage = async (
    grant: JWTPayload,
    offered: ReadonlyArray<OfferedBot>,
    picked: ReadonlyArray<string>,
    refused?: string,
  ) => {
    const origin = new URL(text(grant.redirect)).origin
    const page = consentPage({
      client: text(grant.clientName),
      origin,
      user: typeof grant.user === 'string' ? grant.user : undefined,
      grant: await seal('grant', { ...grant, offered }, FLOW_SECONDS),
      ...(config.bots === undefined ? {} : { bots: { offered, picked, refused } }),
    })
    // The answer lands here and, after its redirect, at the client.
    return htmlPage(page, `'self' ${origin}`, cookie(text(grant.nonce)))
  }

  /** Add the bot whose token the person pasted, then show the page again, the bot on it and ticked. */
  const addBot = async (
    choices: BotChoices,
    grant: JWTPayload,
    offered: ReadonlyArray<OfferedBot>,
    picked: ReadonlyArray<string>,
    token: string,
  ) => {
    const userId = text(grant.sub)
    await checkAllowed(userId)
    if (token === '') return confirmPage(grant, offered, picked, "Paste the bot's token first.")
    const person = {
      id: userId,
      username: typeof grant.username === 'string' ? grant.username : undefined,
    }
    const added = await choices.add(person, token).catch((error: unknown) => {
      log(`Couldn't add a bot for Discord user ${userId}: ${reason(error)}`)
      return { refused: "Textile couldn't add that bot. Try again in a minute." }
    })
    if ('refused' in added) return confirmPage(grant, offered, picked, added.refused)
    const { bot } = added
    return confirmPage(
      grant,
      [...offered.filter(({ id }) => id !== bot.id), bot],
      [...picked, bot.id],
    )
  }

  /**
   * The person's answer on the confirm page. Connect records the client grant, with the bots they
   * ticked, and issues the code; Cancel returns `access_denied`; Add bot shows the page again. A
   * replayed answer can mint a second code, but both carry the same client grant, whose bots stay as
   * first recorded, and enclose the same Discord refresh token, so Discord honours only the first
   * one redeemed.
   */
  const authorizeConsent = async (request: Request) => {
    if (request.headers.get('origin') !== issuer) throw new Error('Invalid origin')
    const params = new URLSearchParams(await readBody(request, CONSENT_BODY_LIMIT))
    const grant = await open('grant', text(params.get('grant')))
    checkBrowser(request, grant)
    const decision = params.get('decision')
    if (decision !== 'allow' && decision !== 'add') {
      return toClient(grant, { error: 'access_denied' })
    }
    const offered = Schema.decodeUnknownSync(Schema.Array(OfferedBot))(grant.offered ?? [])
    const picked = [...new Set(params.getAll('bot'))]
    if (!picked.every((id) => offered.some((bot) => bot.id === id))) {
      throw new Error('A bot the page did not offer')
    }
    const token = params.get('token')?.trim() ?? ''
    // A token still in its field when they press Connect is a bot they meant to add.
    if (config.bots !== undefined && (decision === 'add' || token !== '')) {
      return addBot(config.bots, grant, offered, picked, token)
    }
    const consent = {
      id: text(grant.grantId),
      userId: text(grant.sub),
      clientId: text(grant.clientId),
      clientName: text(grant.clientName),
      bots: picked,
    }
    try {
      await config.grants?.create(consent)
    } catch (error) {
      log(`Couldn't record a client grant: ${reason(error)}`)
      return toClient(grant, { error: 'temporarily_unavailable' })
    }
    return toClient(grant, await codeFor(grant))
  }

  /**
   * Let a person in by the invite they brought, which someone who has access already keeps unspent.
   * Resolves whether they have access now.
   */
  const joinBy = async (invite: string, userId: string) => {
    if (await allowed(userId)) return true
    if (config.invites === undefined) return false
    return fromStorage('use an invite', config.invites.use(invite, userId))
  }

  /** Whether the invite link in the body lets someone in, and why not; never whose it is. */
  const invite = async (request: Request) => {
    const code = text(new URLSearchParams(await readBody(request)).get('code'))
    if (config.invites === undefined) return json(200, { state: 'unknown' })
    return json(200, { state: await fromStorage('read an invite', config.invites.state(code)) })
  }

  const token = async (request: Request) => {
    const params = new URLSearchParams(await readBody(request))
    const clientId = text(params.get('client_id'))
    if (params.get('resource') !== resource) throw new Error('Wrong resource')
    if (params.get('grant_type') === 'authorization_code') {
      await open('client', clientId)
      const code = await open('code', text(params.get('code')))
      const verifier = text(params.get('code_verifier'))
      if (
        code.clientId !== clientId ||
        code.redirect !== params.get('redirect_uri') ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        code.challenge !== challenge(verifier)
      )
        throw new Error('Wrong code binding')
      const invite = params.get('invite')
      if (invite !== null && !(await joinBy(invite, text(code.sub))))
        return json(403, { error: 'access_denied' })
      // Redeeming rotates the sealed Discord refresh token, so a replayed code fails at Discord.
      return rotate(clientId, code)
    }
    if (params.get('grant_type') === 'refresh_token') {
      // The sealed client ID was a live registration at sign-in, so a chain outlives its expiry.
      // Bindings are checked before Discord rotates, so a misdirected request spends nothing.
      const grant = await open('refresh', text(params.get('refresh_token')))
      if (grant.clientId !== clientId || !['mcp', null].includes(params.get('scope')))
        throw new Error('Wrong refresh binding')
      return rotate(clientId, grant)
    }

    return json(400, { error: 'unsupported_grant_type' })
  }

  const preflight = async () =>
    new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'cache-control': 'no-store',
      },
    })
  const routes: Record<string, (request: Request) => Promise<Response>> = {
    'POST /register': register,
    'GET /authorize': authorizeStart,
    'POST /authorize': authorizeConsent,
    'GET /auth/discord/callback': discordCallback,
    'POST /token': token,
    'POST /invite': invite,
    'OPTIONS /register': preflight,
    'OPTIONS /token': preflight,
  }

  return {
    /**
     * Checks the relay credential, its client grant, and the enclosed Discord grant on every
     * request. `extra` has the person's `discordUserId` and `username`, and the client's `grantId` or, for the
     * site's own session, `site: true`.
     */
    authorize: async (request: Request) => {
      try {
        return await verifyBearerToken(request.headers.get('authorization'), bearerOptions)
      } catch (error) {
        if (error instanceof DiscordAccessDenied) {
          return json(403, { error: 'access_denied', error_description: error.message })
        }
        if (error instanceof StorageUnavailable) return storageUnavailable()
        if (error instanceof DiscordUnavailable)
          return json(
            error.status,
            { error: 'discord_login_unavailable' },
            error.status === 429 ? { 'retry-after': error.retryAfter } : {},
          )
        return error instanceof OAuthError
          ? bearerAuthChallengeResponse(error, bearerOptions)
          : json(502, { error: 'discord_login_unavailable' })
      }
    },
    /**
     * Whether a person has access, by the allowlist or by invite, for work done in their name without
     * their login. Rejects while that can't be read.
     */
    allowed,
    /**
     * The servers the person behind `request`, which `authorize` let in, belongs to, as Discord
     * lists them now, or undefined when they signed in without the `guilds` scope. Rejects when
     * Discord can't be asked.
     */
    guilds: async (request: Request) => {
      const bearer = request.headers.get('authorization')?.replace(/^Bearer /i, '')
      const claims = await open('access', text(bearer))
      if (claims.guilds !== true) return undefined
      return Schema.decodeUnknownSync(Schema.Array(PersonGuild))(
        await discordJson('/users/@me/guilds', {
          headers: { authorization: `Bearer ${text(claims.discordToken)}` },
        }),
      )
    },
    /** Handle OAuth routes before the MCP origin gate; token requests do not rely on cookies. */
    fetch: async (request: Request): Promise<Response | undefined> => {
      const url = new URL(request.url)
      const discovery = oauthMetadataResponse(request, {
        oauthMetadata: metadata,
        resourceServerUrl: new URL(resource),
        scopesSupported: ['mcp'],
      })
      if (discovery !== undefined) {
        discovery.headers.set('cache-control', 'no-store')
        return discovery
      }
      if (!OAUTH_PATHS.includes(url.pathname)) return undefined
      const route = routes[`${request.method} ${url.pathname}`]
      if (route === undefined) return json(405, { error: 'invalid_request' })
      try {
        return await route(request)
      } catch (error) {
        if (error instanceof StorageUnavailable) return storageUnavailable()
        if (error instanceof DiscordUnavailable)
          return json(
            error.status,
            { error: 'temporarily_unavailable' },
            error.status === 429 ? { 'retry-after': error.retryAfter } : {},
          )
        // OAuth error bodies must never include Discord responses, codes, or credentials.
        return json(400, {
          error: url.pathname === '/token' ? 'invalid_grant' : 'invalid_request',
          error_description: 'Authorization failed. Start Discord login again.',
        })
      }
    },
  }
}
