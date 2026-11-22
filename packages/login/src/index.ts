/**
 * Textile's OAuth server: client registration, Discord sign-in, relay tokens, the allowlist, and
 * the waitlist join. The auth server Worker (apps/auth) serves its routes on Cloudflare; central
 * serves them too where it runs alone, and checks the relay tokens on `/mcp`. Everything here runs
 * in Node and in workerd with `nodejs_compat`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { ConfigurationError, renderCause } from '@discord-mcp/core'
import { createRateLimiter, DiscordRest } from '@discord-mcp/discord-api/relay'
import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  OAuthError,
  OAuthErrorCode,
  oauthMetadataResponse,
  verifyBearerToken,
} from '@modelcontextprotocol/server'
import { Config, Duration, Effect, Option, Redacted, Schema } from 'effect'
import { EncryptJWT, type JWTPayload, jwtDecrypt } from 'jose'
import { MARK_PNG } from './mark.ts'

const FLOW_SECONDS = 600
const CODE_SECONDS = 60
const ACCESS_SECONDS = 7 * 24 * 3600
const CLIENT_SECONDS = 30 * 24 * 3600
// Each refresh issues a new envelope, so active logins never lapse; an idle one dies after this.
const REFRESH_SECONDS = 30 * 24 * 3600
const BODY_LIMIT = 16_384
/**
 * The consent page's styles: the site's dark palette and type (apps/web/src/lib/tokens.css), with
 * violet and amber glowing behind the panel as the threads do. Inline, so the CSP allows them by hash.
 */
const CONSENT_STYLES = `
:root{color-scheme:dark;--paper:#07060c;--surface:#110f19;--rule:#221f2e;--ink:#f4f2fa;--text:#d9d6e4;--muted:#9f9bb0;--accent:#7a45f0;--focus:#b9a2ff;--violet:#7a45ff;--amber:#ff9f5a}
*{box-sizing:border-box}
html{background:var(--paper)}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:1.5rem 1rem;color:var(--text);font:1.0625rem/1.6 "Geist Variable",Geist,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased;background:radial-gradient(40rem 28rem at 15% 0%,color-mix(in srgb,var(--violet) 22%,transparent),transparent 70%),radial-gradient(36rem 26rem at 90% 100%,color-mix(in srgb,var(--amber) 14%,transparent),transparent 70%),var(--paper)}
main{width:100%;max-width:30rem;padding:2rem 1.5rem;border:1px solid var(--rule);border-radius:1.125rem;background:color-mix(in srgb,var(--surface) 88%,transparent)}
img{display:block;margin-bottom:1.25rem}
h1{margin:0 0 .75rem;color:var(--ink);font-size:1.75rem;font-weight:600;letter-spacing:-.035em;line-height:1.1;text-wrap:balance;overflow-wrap:anywhere}
p{margin:0 0 1.75rem;text-wrap:pretty;overflow-wrap:anywhere}
strong{color:var(--ink);font-weight:550}
code{color:var(--ink);font:.95em ui-monospace,"SF Mono",Menlo,Consolas,monospace}
form{display:flex;flex-wrap:wrap;gap:.75rem}
button{flex:1 1 auto;white-space:nowrap;min-height:3.25rem;padding:.75rem 1.5rem;border:1px solid transparent;border-radius:999px;font:inherit;font-weight:550;line-height:1.2;cursor:pointer;transition:background-color 150ms ease-out,border-color 150ms ease-out,box-shadow 150ms ease-out}
button:focus-visible{outline:2px solid var(--focus);outline-offset:4px}
.primary{color:#fff;background-color:var(--accent);background-image:linear-gradient(180deg,rgb(255 255 255/.12),transparent);box-shadow:inset 0 1px 0 rgb(255 255 255/.18),0 8px 28px -10px color-mix(in srgb,var(--accent) 70%,transparent)}
.primary:hover{background-color:color-mix(in srgb,var(--accent) 90%,black);box-shadow:inset 0 1px 0 rgb(255 255 255/.18),0 10px 34px -8px color-mix(in srgb,var(--accent) 90%,transparent)}
.secondary{color:var(--ink);background:transparent;border-color:color-mix(in srgb,var(--ink) 34%,transparent)}
.secondary:hover{border-color:var(--ink);background:color-mix(in srgb,var(--ink) 6%,transparent)}
@media (min-width:40rem){main{padding:2.5rem}h1{font-size:2rem}}
`
const CONSENT_STYLE_HASH = createHash('sha256').update(CONSENT_STYLES).digest('base64')
/**
 * Asks someone who just signed in with Discord to connect a third-party client. `client` is the
 * name it registered itself as; `origin` is where the code goes, which is what really identifies
 * it. `user` is their Discord name, when Discord gave one. `grant` is the sealed pending grant.
 */
const consentPage = (page: {
  client: string
  origin: string
  user: string | undefined
  grant: string
}) => {
  const client = escapeHtml(page.client)
  const signedIn =
    page.user === undefined
      ? 'You’re signed in with Discord.'
      : `You’re signed in as <strong>${escapeHtml(page.user)}</strong>.`
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Connect ${client} to Textile?</title><style>${CONSENT_STYLES}</style><body><main><img src="${MARK_PNG}" alt="" width="48" height="48"><h1>Connect ${client} to Textile?</h1><p>${signedIn} Connecting lets <strong>${client}</strong>, at <code>${escapeHtml(page.origin)}</code>, use Textile for you with the bot token it supplies.</p><form method="post" action="/authorize"><input type="hidden" name="grant" value="${escapeHtml(page.grant)}"><button class="primary" name="decision" value="allow">Connect</button><button class="secondary" name="decision" value="deny">Cancel</button></form></main></body></html>`
}
const random = () => randomBytes(32).toString('base64url')
const challenge = (value: string) => createHash('sha256').update(value).digest('base64url')
const now = () => Math.floor(Date.now() / 1000)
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
/** Discord's `/users/@me`, as far as the waitlist reads it. `email` needs the `email` scope. */
const Profile = Schema.Struct({ email: Schema.optional(Schema.NullOr(Schema.String)) })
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
}

/**
 * The community settings: all three turn joining on, and none leave it off. Partial settings or
 * malformed IDs fail startup.
 */
export const communityConfig = Effect.gen(function* () {
  const optional = (name: string) => Config.string(name).pipe(Config.withDefault(''))
  const guildId = yield* optional('DISCORD_COMMUNITY_GUILD_ID')
  const botToken = yield* Config.redacted('DISCORD_COMMUNITY_BOT_TOKEN').pipe(
    Config.withDefault(Redacted.make('')),
  )
  const waitlistRoleId = yield* optional('DISCORD_COMMUNITY_WAITLIST_ROLE_ID')
  const settings = {
    DISCORD_COMMUNITY_GUILD_ID: guildId,
    DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(botToken),
    DISCORD_COMMUNITY_WAITLIST_ROLE_ID: waitlistRoleId,
  }
  const missing = Object.entries(settings).filter(([, value]) => value === '')
  if (missing.length === Object.keys(settings).length) return undefined
  if (missing.length > 0)
    return yield* Effect.fail(
      new ConfigurationError({
        variable: missing.map(([name]) => name).join(', '),
        message:
          'Set DISCORD_COMMUNITY_GUILD_ID, DISCORD_COMMUNITY_BOT_TOKEN, and DISCORD_COMMUNITY_WAITLIST_ROLE_ID together, or none of them.',
      }),
    )
  for (const [variable, id] of [
    ['DISCORD_COMMUNITY_GUILD_ID', guildId],
    ['DISCORD_COMMUNITY_WAITLIST_ROLE_ID', waitlistRoleId],
  ] as const)
    if (!SNOWFLAKE.test(id))
      return yield* Effect.fail(
        new ConfigurationError({ variable, message: `${variable} must be a Discord ID.` }),
      )
  return { guildId, botToken, waitlistRoleId } satisfies Community
})

/**
 * Saves someone who signed in to the waitlist, with the email Discord gave, or null when it gave
 * none, so Textile can email them once when they get access. Called on every sign-in, allowed or
 * not. Its errors must never carry the email: sign-in logs them.
 */
export type WaitlistStore = (discordUserId: string, email: string | null) => Promise<void>

export interface LoginConfig {
  readonly publicBaseUrl: string
  readonly clientId: string
  readonly clientSecret: Redacted.Redacted<string>
  /** A stable, random 32-byte base64 key. Rotation invalidates all issued credentials. */
  readonly encryptionKey: Redacted.Redacted<string>
  /** Undefined allows any human; an empty list denies everyone. Checked on every request. */
  readonly allowedUserIds?: ReadonlyArray<string>
  /** Set, sign-in asks for `guilds.join` and adds everyone to this server's waitlist. */
  readonly community?: Community
  /** Set, sign-in asks for `email` and saves everyone who signs in here. Unset, it saves nothing. */
  readonly waitlistStore?: WaitlistStore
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
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const safeRedirect = (value: string) => {
  const url = new URL(value)
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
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
const readBody = async (request: Request) => {
  const reader = request.body?.getReader()
  if (reader === undefined) throw new Error('Missing body')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks).toString('utf8')
      size += chunk.value.byteLength
      if (size > BODY_LIMIT) throw new Error('Body too large')
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

/**
 * Discord-backed OAuth issuer and resource gate. Bot credentials never enter this module.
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
  if (
    base.protocol !== 'https:' &&
    !(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
  ) {
    throw new Error('PUBLIC_BASE_URL must use HTTPS outside loopback.')
  }
  const issuer = base.origin
  const resource = `${issuer}/mcp`
  const callback = `${issuer}/auth/discord/callback`
  /** The site's own sign-in callback (apps/web), on the issuer's origin. It skips consent. */
  const firstPartyRedirect = `${issuer}/auth/callback`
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
    const response = await discordFetch(`https://discord.com/api/v10${path}`, {
      ...init,
      // workerd refuses `redirect: 'error'`. Discord's API never redirects, so a 3xx is an outage.
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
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
    return response.json() as Promise<unknown>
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
  const allowed = (userId: string) => allowedUsers === undefined || allowedUsers.has(userId)
  const identity = async (token: string, subject?: string) => {
    const userId = (await discordUser(token, subject)).id
    if (!allowed(userId))
      throw new DiscordAccessDenied('Your Discord account is not allowed to use this relay.')
    return userId
  }
  const log = config.log ?? ((message: string) => process.stderr.write(`${message}\n`))
  /**
   * Adds the person to the community server with the Waitlist role, as the community bot. Resolves
   * to whether they now hold the role. A failure is logged without credentials and never thrown,
   * so it can't block a sign-in.
   */
  const waitlist = (community: Community) => {
    // One limiter for the community bot, so concurrent sign-ins queue in its rate-limit buckets.
    const rest = DiscordRest.shared(
      community.botToken,
      createRateLimiter(COMMUNITY_REST, discordFetch),
    )
    return async (userId: string, tokens: typeof TokenResponse.Type) => {
      if (!tokens.scope.split(' ').includes('guilds.join')) {
        log(
          `Discord user ${userId} signed in without the guilds.join scope; not added to the waitlist.`,
        )
        return false
      }
      const member = `/guilds/${community.guildId}/members/${userId}` as const
      const joined = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const discord = yield* DiscordRest
          const added = yield* discord.request({
            method: 'PUT',
            route: member,
            body: { access_token: tokens.access_token, roles: [community.waitlistRoleId] },
            operationFamily: 'waitlist',
          })
          // 201 returns the new member. 204, with an empty body, means they were already in the
          // server, and Discord ignores `roles`, so the role is added on its own.
          if (added instanceof ArrayBuffer)
            yield* discord.request({
              method: 'PUT',
              route: `${member}/roles/${community.waitlistRoleId}`,
              operationFamily: 'waitlist',
            })
        }).pipe(
          Effect.provide(rest),
          // Interrupting at the deadline cancels the requests still queued or waiting to retry.
          Effect.timeoutOption(Duration.millis(JOIN_DEADLINE_MS)),
        ),
      )
      if (joined._tag === 'Success') {
        if (Option.isSome(joined.value)) return true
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
   * The person's email, or null when the grant has no `email` scope or Discord's profile lookup
   * fails. The failure is logged with a fixed reason: a parse error can quote the profile itself.
   */
  const emailOf = async (userId: string, tokens: typeof TokenResponse.Type) => {
    if (!tokens.scope.split(' ').includes('email')) return null
    try {
      const profile = Schema.decodeUnknownOption(Profile)(
        await discordJson('/users/@me', {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        }),
      )
      return Option.getOrUndefined(profile)?.email ?? null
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
  const issue = async (tokens: typeof TokenResponse.Type, clientId: string, subject: string) => {
    const expiresIn = Math.min(ACCESS_SECONDS, Math.floor(tokens.expires_in))
    return json(200, {
      access_token: await seal(
        'access',
        { sub: subject, clientId, discordToken: tokens.access_token },
        expiresIn,
      ),
      refresh_token: await seal(
        'refresh',
        { sub: subject, clientId, discordRefresh: tokens.refresh_token },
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
        const subject = await identity(text(claims.discordToken), text(claims.sub))
        return {
          token,
          clientId: text(claims.clientId),
          scopes: ['mcp'],
          expiresAt: claims.exp ?? 0,
          resource: new URL(resource),
          extra: { discordUserId: subject },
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
    if (JSON.stringify(redirects).length > 2048) throw new Error('Client redirects too large')
    return json(201, {
      ...client,
      client_id: await seal(
        'client',
        { redirects, name: client.client_name ?? 'MCP client' },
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
        clientName: text(client.name),
        redirect,
        state: params.get('state') ?? '',
        challenge: params.get('code_challenge'),
        nonce,
        discordVerifier,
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
      scope: discordScope,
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

  /** Sends the browser back to the client's redirect URI with `params`, its state, and the issuer. */
  const toClient = (grant: JWTPayload, params: Record<string, string>) => {
    const destination = new URL(text(grant.redirect))
    for (const [name, value] of Object.entries(params)) destination.searchParams.set(name, value)
    destination.searchParams.set('state', String(grant.state))
    destination.searchParams.set('iss', issuer)
    return new Response(null, {
      status: 302,
      headers: {
        location: destination.href,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': cookie('', 0),
      },
    })
  }
  /** The authorization code for a confirmed grant: single-use, as it encloses Discord's refresh token. */
  const codeFor = async (grant: JWTPayload) => ({
    code: await seal(
      'code',
      {
        clientId: grant.clientId,
        redirect: grant.redirect,
        challenge: grant.challenge,
        sub: text(grant.sub),
        discordRefresh: grant.discordRefresh,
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
    const tokens = await exchange({
      grant_type: 'authorization_code',
      code: text(url.searchParams.get('code')),
      redirect_uri: callback,
      code_verifier: text(flow.discordVerifier),
    })
    const user = await discordUser(tokens.access_token)
    // Everyone who signs in joins the waitlist, allowed or not, so it happens before the check.
    const [joined] = await Promise.all([
      joinWaitlist?.(user.id, tokens) ?? false,
      saveToWaitlist?.(user.id, tokens),
    ])
    if (!allowed(user.id))
      // Tells the client when this denial put the person on the waitlist, in the community server.
      return toClient(flow, { error: 'access_denied', ...(joined ? { waitlist: 'joined' } : {}) })
    const grant = {
      clientId: flow.clientId,
      redirect: flow.redirect,
      state: flow.state,
      challenge: flow.challenge,
      nonce: flow.nonce,
      sub: user.id,
      discordRefresh: tokens.refresh_token,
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
    const page = consentPage({
      client: text(flow.clientName),
      origin: new URL(text(flow.redirect)).origin,
      user: user.global_name ?? user.username,
      grant: await seal('grant', grant, FLOW_SECONDS),
    })
    return new Response(page, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // no-referrer also strips Origin from a browser's form POST, breaking the CSRF check.
        'referrer-policy': 'same-origin',
        'x-frame-options': 'DENY',
        // The mark is an inline data: image; nothing else loads. Form submissions may land only
        // here and, after the redirect, at the client.
        'content-security-policy': `default-src 'none'; style-src 'sha256-${CONSENT_STYLE_HASH}'; img-src data:; form-action 'self' ${new URL(text(flow.redirect)).origin}; frame-ancestors 'none'; base-uri 'none'`,
        'set-cookie': cookie(text(flow.nonce)),
      },
    })
  }

  /**
   * The person's answer on the consent page. Connect issues the code; Cancel returns
   * `access_denied`. A replayed answer can mint a second code, but both enclose the same Discord
   * refresh token, so Discord honours only the first one redeemed.
   */
  const authorizeConsent = async (request: Request) => {
    if (request.headers.get('origin') !== issuer) throw new Error('Invalid origin')
    const params = new URLSearchParams(await readBody(request))
    const grant = await open('grant', text(params.get('grant')))
    checkBrowser(request, grant)
    if (params.get('decision') !== 'allow') return toClient(grant, { error: 'access_denied' })
    return toClient(grant, await codeFor(grant))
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
      // Redeeming rotates the sealed Discord refresh token, so a replayed code fails at Discord.
      const tokens = await exchange({
        grant_type: 'refresh_token',
        refresh_token: text(code.discordRefresh),
      })
      return issue(tokens, clientId, await identity(tokens.access_token, text(code.sub)))
    }
    if (params.get('grant_type') === 'refresh_token') {
      // The sealed client ID was a live registration at sign-in, so a chain outlives its expiry.
      // Bindings are checked before Discord rotates, so a misdirected request spends nothing.
      const grant = await open('refresh', text(params.get('refresh_token')))
      if (grant.clientId !== clientId || !['mcp', null].includes(params.get('scope')))
        throw new Error('Wrong refresh binding')
      const tokens = await exchange({
        grant_type: 'refresh_token',
        refresh_token: text(grant.discordRefresh),
      })
      return issue(tokens, clientId, await identity(tokens.access_token, text(grant.sub)))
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
    'OPTIONS /register': preflight,
    'OPTIONS /token': preflight,
  }

  return {
    /** Checks the relay credential and rechecks the enclosed Discord grant on every MCP request. */
    authorize: async (request: Request) => {
      try {
        return await verifyBearerToken(request.headers.get('authorization'), bearerOptions)
      } catch (error) {
        if (error instanceof DiscordAccessDenied) {
          return json(403, { error: 'access_denied', error_description: error.message })
        }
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
      if (!['/register', '/authorize', '/auth/discord/callback', '/token'].includes(url.pathname))
        return undefined
      const route = routes[`${request.method} ${url.pathname}`]
      if (route === undefined) return json(405, { error: 'invalid_request' })
      try {
        return await route(request)
      } catch (error) {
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
