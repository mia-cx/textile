/**
 * Agents' Discord calls, which central on Cloudflare makes for an MCP request with the token the
 * agent sent. They carry no grants: holding the bot's token is an agent's whole authority, as on a
 * bot host. Only central's binding to the `Bot` object reaches them; the outbound Worker calls
 * `serve` alone, so no path from user code does.
 *
 * As on a bot host, only the token Discord last accepted for the bot checks in through the bot's
 * buckets, with rejections counted in a guard of its own. Any other token, forged or freshly reset,
 * is checked on a limiter of its own first, so anyone who can name the bot's public ID can't fill
 * its buckets or trip its guard.
 */
import { DiscordApiError, DiscordRateLimitError } from '@textile/core'
import {
  fromRemoteCall,
  type Outcome,
  outcomeOf,
  type RemoteAnswer,
  type RemoteCall,
  remoteAnswer,
} from '@textile/discord-api/remote'
import {
  createRateLimiter,
  type DiscordRequest,
  DiscordRest,
  type RateLimiter,
  type RestConfig,
} from '@textile/discord-api/rest'
import { Effect, Redacted } from 'effect'

const UNAUTHORIZED = 401
const WHO_AM_I: DiscordRequest = {
  method: 'GET',
  route: '/users/@me',
  operationFamily: 'authentication',
}

const markOf = async (token: string) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString(
    'base64url',
  )

const isBotNamed = (value: unknown, botId: string) =>
  typeof value === 'object' &&
  value !== null &&
  'bot' in value &&
  value.bot === true &&
  'id' in value &&
  value.id === botId

const rejected = (error: Outcome) =>
  !error.ok && error.error._tag === 'DiscordApiError' && error.error.httpStatus === UNAUTHORIZED

/** Not this bot's token, though Discord accepted it: refused as Discord refuses a bad one. */
const ANOTHER_BOT: Outcome = {
  ok: false,
  error: new DiscordApiError({
    message: 'The token belongs to another bot.',
    httpStatus: UNAUTHORIZED,
    retryable: false,
    issues: [],
  }),
}

/** How long someone past the limit on new tokens is told to wait: the limit's period. */
const NEW_TOKENS_RETRY_MS = 60_000
/** What someone gets who sent too many tokens Discord hasn't accepted. */
const TOO_MANY_TOKENS: Outcome = {
  ok: false,
  error: new DiscordRateLimitError({
    message: 'Too many bot tokens to check right now. Try again in a minute.',
    retryAfterMs: NEW_TOKENS_RETRY_MS,
    global: false,
  }),
}

/** How a token check ended, and the guard the token's calls then count rejections in. */
interface Admission {
  readonly outcome: Outcome
  readonly guard?: RateLimiter['guard']
}

/** How long a stored token Discord refused counts as refused, unless another replaces it. */
const REFUSED_TOKEN_MS = 60_000

/** Who sent a token, whose limit it counts toward: nobody, for the one storage holds. */
type Sender = { readonly personId: string | undefined } | 'stored'

/**
 * One bot's agent calls, through `limiter`, the bot's shared buckets. `newTokens` limits how many
 * tokens each person may have checked that Discord hasn't accepted here: every check comes from
 * addresses all bots share, which Discord blocks after too many refusals.
 */
export const agentCalls = (
  limiter: RateLimiter,
  rest: Omit<RestConfig, 'token'>,
  newTokens: RateLimit,
) => {
  /** The token Discord last accepted, by its mark, and the guard its rejections count in. */
  let accepted:
    | { readonly mark: string; readonly token: string; readonly guard: RateLimiter['guard'] }
    | undefined

  const send = (
    token: string,
    through: RateLimiter,
    call: DiscordRequest,
    signal: AbortSignal | undefined,
  ) =>
    Effect.runPromise(
      outcomeOf(Effect.flatMap(DiscordRest, (client) => client.request(call))).pipe(
        Effect.provide(DiscordRest.shared(Redacted.make(token), through)),
      ),
      { signal },
    )

  /** Discord's answer to who `token` is, through `through`: the bot's user, or why it's refused. */
  const whoAmI = async (
    botId: string,
    token: string,
    through: RateLimiter,
    signal: AbortSignal | undefined,
  ): Promise<Outcome> => {
    const verified = await send(token, through, WHO_AM_I, signal)
    return !verified.ok || isBotNamed(verified.value, botId) ? verified : ANOTHER_BOT
  }

  /** The stored token Discord last refused, by its mark, and until when it isn't asked again. */
  let refusedStored:
    | { readonly mark: string; readonly outcome: Outcome; readonly until: number }
    | undefined

  /** People's new tokens being checked, by mark: requests sent together share one check. */
  const checking = new Map<string, Promise<Admission>>()

  /** Check `token` with Discord as `botId`'s. */
  const admit = async (
    botId: string,
    token: string,
    sender: Sender,
    signal?: AbortSignal,
  ): Promise<Admission> => {
    const mark = await markOf(token)
    const known = accepted?.mark === mark ? accepted : undefined
    if (known !== undefined) {
      const outcome = await whoAmI(botId, token, { ...limiter, guard: known.guard }, signal)
      if (outcome.ok) return { outcome, guard: known.guard }
      // Discord now refuses the token it last accepted: it was reset.
      if (rejected(outcome) && accepted === known) accepted = undefined
      return { outcome }
    }
    if (sender === 'stored') {
      if (refusedStored?.mark === mark && Date.now() < refusedStored.until) {
        return { outcome: refusedStored.outcome }
      }
      const admission = await admitNew(botId, token, mark, signal)
      const { outcome } = admission
      if (rejected(outcome)) {
        refusedStored = { mark, outcome, until: Date.now() + REFUSED_TOKEN_MS }
      }
      return admission
    }
    const running = checking.get(mark)
    if (running !== undefined) return running
    const check = newTokens
      .limit({ key: sender.personId ?? '' })
      .then(({ success }) =>
        success ? admitNew(botId, token, mark) : { outcome: TOO_MANY_TOKENS },
      )
      .finally(() => checking.delete(mark))
    checking.set(mark, check)
    return check
  }

  /** Check a token Discord hasn't accepted here, on a limiter of its own. */
  const admitNew = async (
    botId: string,
    token: string,
    mark: string,
    signal?: AbortSignal,
  ): Promise<Admission> => {
    const own = createRateLimiter(rest)
    try {
      const outcome = await whoAmI(botId, token, own, signal)
      if (!outcome.ok) return { outcome }
      accepted = { mark, token, guard: own.guard }
      return { outcome, guard: own.guard }
    } finally {
      own.close()
    }
  }

  return {
    /**
     * The token Discord last accepted for an agent, if its mark is `mark`: what a script central
     * started for that agent runs as, kept in memory only, as the stored token is.
     */
    tokenWith: (mark: string) => (accepted?.mark === mark ? accepted.token : undefined),

    /** Check `token` with Discord: the bot's user, or why it's refused. */
    verify: async (botId: string, token: string, sender: Sender): Promise<RemoteAnswer> =>
      remoteAnswer((await admit(botId, token, sender)).outcome),

    /**
     * Make `call` as `token`, which must be the bot's, on the bot's buckets. Once `signal` aborts,
     * it rejects, and nothing more of it reaches Discord.
     */
    call: async (
      botId: string,
      token: string,
      call: RemoteCall,
      sender: Sender,
      signal?: AbortSignal,
    ): Promise<RemoteAnswer> => {
      const mark = await markOf(token)
      let guard = accepted?.mark === mark ? accepted.guard : undefined
      if (guard === undefined) {
        const admitted = await admit(botId, token, sender, signal)
        if (admitted.guard === undefined) return remoteAnswer(admitted.outcome)
        guard = admitted.guard
      }
      const outcome = await send(token, { ...limiter, guard }, fromRemoteCall(call), signal)
      if (rejected(outcome) && accepted?.mark === mark) accepted = undefined
      return remoteAnswer(outcome)
    },
  }
}
