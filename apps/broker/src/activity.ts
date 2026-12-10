/**
 * A bot's Discord Activity sign-in: trading the code its client got from `authorize()` for an
 * access token with the application's client secret, and finding which Discord user an access
 * token belongs to. Both call Discord as the application, never as the bot. See
 * apps/docs/research/discord-activities.md.
 */

const DISCORD_API = 'https://discord.com/api/v10'
/** How long a verified token's user is kept: a revoked token works at most this much longer. */
const VERIFIED_FOR_MS = 60_000
/** The most verified tokens a bot keeps; past it, the oldest goes first. */
const VERIFIED_KEPT = 1_000
/** Longer than any token Discord issues; a longer one is refused without asking Discord. */
const TOKEN_LIMIT_CHARS = 512
/** Longer than any code Discord issues. */
const CODE_LIMIT_CHARS = 512

/** What the Activity's client is answered: the status, and a JSON body. */
export interface SignInAnswer {
  readonly status: number
  readonly body: Readonly<Record<string, unknown>>
}

/**
 * Trade `code` for an access token of application `applicationId`, with its client secret, as
 * Discord's Activity guide does on its server. The client gets the token, never the refresh token,
 * which only the client secret could use.
 */
export const exchangeCode = async (
  applicationId: string,
  clientSecret: string,
  code: unknown,
): Promise<SignInAnswer> => {
  if (typeof code !== 'string' || code === '' || code.length > CODE_LIMIT_CHARS) {
    return { status: 400, body: { error: 'invalid_request', message: 'Send { "code": "..." }.' } }
  }
  const response = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: applicationId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
    }),
  })
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok || typeof answer.access_token !== 'string') {
    // Discord's own error, such as `invalid_grant` for a used code, or `invalid_client` for a
    // wrong client secret; never its description, which could echo what was sent.
    const error = typeof answer.error === 'string' ? answer.error : 'exchange_failed'
    return { status: response.status >= 500 ? 502 : 400, body: { error } }
  }
  const { access_token, token_type, expires_in, scope } = answer
  return { status: 200, body: { access_token, token_type, expires_in, scope } }
}

/**
 * Which Discord user each access token belongs to, as Discord last said, for one application.
 * Only a token Discord issued to that application counts: one from another app is refused.
 */
export const activityUsers = (applicationId: string) => {
  /** By the token's SHA-256, oldest first, so the token itself is never kept. */
  const verified = new Map<string, { readonly userId: string; readonly until: number }>()
  const digest = async (token: string) =>
    Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString(
      'base64',
    )

  /** The user ID `token` belongs to, or undefined when Discord doesn't accept it for this app. */
  return async (token: string): Promise<string | undefined> => {
    if (token === '' || token.length > TOKEN_LIMIT_CHARS) return undefined
    const key = await digest(token)
    const now = Date.now()
    const known = verified.get(key)
    if (known !== undefined && known.until > now) return known.userId
    verified.delete(key)
    // The current authorization, which names the application the token was issued to.
    const response = await fetch(`${DISCORD_API}/oauth2/@me`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (!response.ok) return undefined
    const { application, user, expires } = (await response.json()) as {
      readonly application?: { readonly id?: unknown }
      readonly user?: { readonly id?: unknown }
      readonly expires?: unknown
    }
    if (application?.id !== applicationId || typeof user?.id !== 'string') return undefined
    const expiresAt = typeof expires === 'string' ? Date.parse(expires) : Number.NaN
    verified.set(key, {
      userId: user.id,
      until: Math.min(now + VERIFIED_FOR_MS, Number.isNaN(expiresAt) ? Infinity : expiresAt),
    })
    for (const oldest of verified.keys()) {
      if (verified.size <= VERIFIED_KEPT) break
      verified.delete(oldest)
    }
    return user.id
  }
}
