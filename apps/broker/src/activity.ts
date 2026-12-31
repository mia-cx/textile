/**
 * A bot's Discord Activity sign-in: trading the code its client got from `authorize()` for an
 * access token with the application's client secret, and finding which Discord user an access
 * token belongs to. Both call Discord as the application, never as the bot, on behalf of anyone
 * who reaches the Activity host, so both share one bounded budget of calls per bot. Discord bans an
 * egress address for too many invalid requests, whichever bot sent them, so the budget protects
 * every bot. See apps/docs/research/discord-activities.md.
 */

const DISCORD_API = 'https://discord.com/api/v10'
/** How long a verified token's user is kept: a revoked token works at most this much longer. */
const VERIFIED_FOR_MS = 60_000
/** How long a token Discord refused stays refused without asking again. */
const REJECTED_FOR_MS = 30_000
/** The most tokens a bot remembers, verified or refused; past it, the oldest goes first. */
const TOKENS_KEPT = 1_000
/** Longer than any token Discord issues; a longer one is refused without asking Discord. */
const TOKEN_LIMIT_CHARS = 512
/** Longer than any code Discord issues. */
const CODE_LIMIT_CHARS = 512
/** The most OAuth2 calls one bot may have waiting on Discord at once. */
export const OAUTH_CALLS_IN_FLIGHT = 8
/** The most OAuth2 calls one bot may start in a minute. */
export const OAUTH_CALLS_PER_MINUTE = 120
/**
 * The most tokens and codes Discord may refuse one caller in a minute before it has to wait, well
 * inside the bot's budget, so one caller's junk leaves the rest for everyone else. A zone's Workers
 * carry many people, as Discord's proxy does, so they get more.
 */
export const REFUSED_PER_CALLER = 10
export const REFUSED_PER_WORKER = OAUTH_CALLS_PER_MINUTE / 2
const MINUTE_MS = 60_000
/** How long to wait after a 429 that names no wait, or a refusal of Textile's own. */
const DEFAULT_RETRY_SECONDS = 1

/** Who sent a request to the Activity host, as the dispatch Worker tells callers apart. */
export interface Caller {
  readonly key: string
  /** Whether it is a zone's Workers rather than one network. */
  readonly worker: boolean
}

/** Discord is not to be asked now: try again in `retryAfter` seconds. */
export interface Throttled {
  readonly retryAfter: number
}

/** What the Activity's client is answered: the status, a JSON body, and when to try again. */
export interface SignInAnswer {
  readonly status: number
  readonly body: Readonly<Record<string, unknown>>
  readonly retryAfter?: number
}

/** Whom an access token belongs to: a user, nobody Discord accepts, or not known yet. */
export type TokenOwner =
  | { readonly userId: string }
  | { readonly invalid: true }
  | { readonly retryAfter: number }

/** How long a 429 says to wait, in seconds, from its body or else its header. */
const retryAfterOf = async (response: Response) => {
  const { retry_after } = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { retry_after?: unknown }
  const seconds =
    typeof retry_after === 'number' ? retry_after : Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_SECONDS
}

/**
 * One bot's budget of OAuth2 calls: at most `OAUTH_CALLS_IN_FLIGHT` at once and
 * `OAUTH_CALLS_PER_MINUTE` a minute, and none at all while Discord said to back off.
 */
const budget = () => {
  let inFlight = 0
  /** When each call of the last minute started, oldest first. */
  const started: number[] = []
  let blockedUntil = 0
  /** Seconds until a call may start, or undefined when one may now. */
  const wait = (now: number) => {
    while (started.length > 0 && (started[0] ?? 0) <= now - MINUTE_MS) started.shift()
    if (now < blockedUntil) return Math.ceil((blockedUntil - now) / 1000)
    if (inFlight >= OAUTH_CALLS_IN_FLIGHT) return DEFAULT_RETRY_SECONDS
    const oldest = started[0]
    if (started.length >= OAUTH_CALLS_PER_MINUTE && oldest !== undefined) {
      return Math.ceil((oldest + MINUTE_MS - now) / 1000)
    }
    return undefined
  }
  /** `call`'s response, or how long to wait: over budget, or Discord answered 429. */
  return async (call: () => Promise<Response>): Promise<Response | Throttled> => {
    const now = Date.now()
    const retryAfter = wait(now)
    if (retryAfter !== undefined) return { retryAfter }
    inFlight += 1
    started.push(now)
    try {
      const response = await call()
      if (response.status !== 429) return response
      const seconds = await retryAfterOf(response)
      blockedUntil = Math.max(blockedUntil, Date.now() + seconds * 1000)
      return { retryAfter: Math.ceil(seconds) }
    } finally {
      inFlight -= 1
    }
  }
}

const throttled = (answer: Response | Throttled): answer is Throttled => 'retryAfter' in answer

/**
 * What each caller has left of its refusals this minute. A question takes one as it's asked, so a
 * burst can't outrun the answers, and gives it back unless Discord refused the token or code.
 */
const refusals = () => {
  const callers = new Map<string, { left: number; readonly until: number }>()
  return {
    /** Take one for `caller`; the function gives it back. Or how long it has to wait. */
    take: ({ key, worker }: Caller): (() => void) | Throttled => {
      const now = Date.now()
      for (const [other, { until }] of callers) if (until <= now) callers.delete(other)
      const allowance = callers.get(key) ?? {
        left: worker ? REFUSED_PER_WORKER : REFUSED_PER_CALLER,
        until: now + MINUTE_MS,
      }
      callers.set(key, allowance)
      if (allowance.left === 0) return { retryAfter: Math.ceil((allowance.until - now) / 1000) }
      allowance.left -= 1
      return () => {
        allowance.left += 1
      }
    },
  }
}

/** Sign-in for application `applicationId`'s Activity, one per bot. */
export const activitySignIn = (applicationId: string) => {
  const withinBudget = budget()
  const refused = refusals()
  /**
   * `call`'s response, within the bot's budget and `caller`'s refusals. A dispatch Worker from
   * before callers had their own names none, and only the budget holds it.
   */
  const ask = async (call: () => Promise<Response>, caller: Caller | undefined) => {
    const taken = caller === undefined ? () => {} : refused.take(caller)
    if (typeof taken !== 'function') return taken
    let answer: Response | Throttled | undefined
    try {
      answer = await withinBudget(call)
      return answer
    } finally {
      const refusal =
        answer !== undefined && !throttled(answer) && answer.status >= 400 && answer.status < 500
      if (!refusal) taken()
    }
  }
  /** Who each token belongs to, as Discord last said, by the token's SHA-256, oldest first. */
  const known = new Map<string, { readonly userId?: string; readonly until: number }>()
  const remember = (key: string, userId: string | undefined, until: number) => {
    known.set(key, userId === undefined ? { until } : { userId, until })
    for (const oldest of known.keys()) {
      if (known.size <= TOKENS_KEPT) break
      known.delete(oldest)
    }
  }
  const digest = async (token: string) =>
    Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString(
      'base64',
    )

  return {
    /**
     * Trade `code` for an access token, with the client secret, as Discord's Activity guide does
     * on its server. The client gets the token, never the refresh token, which only the client
     * secret could use.
     */
    exchange: async (
      clientSecret: string,
      code: unknown,
      caller?: Caller,
    ): Promise<SignInAnswer> => {
      if (typeof code !== 'string' || code === '' || code.length > CODE_LIMIT_CHARS) {
        return {
          status: 400,
          body: { error: 'invalid_request', message: 'Send { "code": "..." }.' },
        }
      }
      const response = await ask(
        () =>
          fetch(`${DISCORD_API}/oauth2/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: applicationId,
              client_secret: clientSecret,
              grant_type: 'authorization_code',
              code,
            }),
          }),
        caller,
      )
      if (throttled(response)) {
        return { status: 503, body: { error: 'try_again_later' }, ...response }
      }
      const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok || typeof answer.access_token !== 'string') {
        // Discord's own error, such as `invalid_grant` for a used code, or `invalid_client` for a
        // wrong client secret; never its description, which could echo what was sent.
        const error = typeof answer.error === 'string' ? answer.error : 'exchange_failed'
        return { status: response.status >= 500 ? 502 : 400, body: { error } }
      }
      const { access_token, token_type, expires_in, scope } = answer
      return { status: 200, body: { access_token, token_type, expires_in, scope } }
    },

    /**
     * Whom `token` belongs to. Only a token Discord issued to this application counts: one from
     * another app is refused. Discord's answer is kept briefly either way.
     */
    owner: async (token: string, caller?: Caller): Promise<TokenOwner> => {
      if (token === '' || token.length > TOKEN_LIMIT_CHARS) return { invalid: true }
      const key = await digest(token)
      const remembered = known.get(key)
      if (remembered !== undefined && remembered.until > Date.now()) {
        return remembered.userId === undefined ? { invalid: true } : { userId: remembered.userId }
      }
      // The current authorization, which names the application the token was issued to.
      const response = await ask(
        () => fetch(`${DISCORD_API}/oauth2/@me`, { headers: { authorization: `Bearer ${token}` } }),
        caller,
      )
      if (throttled(response)) return response
      // Discord's trouble, not the token's: nothing to remember.
      if (response.status >= 500) return { retryAfter: DEFAULT_RETRY_SECONDS }
      const { application, user, expires } = (await response.json().catch(() => ({}))) as {
        readonly application?: { readonly id?: unknown }
        readonly user?: { readonly id?: unknown }
        readonly expires?: unknown
      }
      const now = Date.now()
      if (!response.ok || application?.id !== applicationId || typeof user?.id !== 'string') {
        remember(key, undefined, now + REJECTED_FOR_MS)
        return { invalid: true }
      }
      const expiresAt = typeof expires === 'string' ? Date.parse(expires) : Number.NaN
      remember(
        key,
        user.id,
        Math.min(now + VERIFIED_FOR_MS, Number.isNaN(expiresAt) ? Infinity : expiresAt),
      )
      return { userId: user.id }
    },
  }
}
