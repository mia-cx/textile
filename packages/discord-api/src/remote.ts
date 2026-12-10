/**
 * Discord calls carried to the broker's `Bot` object over Workers RPC, for central on Cloudflare.
 * A `DiscordRequest` becomes plain data, and its answer comes back as a value or one of
 * `DiscordRest`'s tagged errors, encoded, so the caller fails with the same error a local client
 * would raise. Workers-safe: no Node module.
 */
import {
  DiscordApiError,
  DiscordPermissionError,
  DiscordRateLimitError,
  RateGuardTrippedError,
} from '@textile/core'
import { Effect, Schema } from 'effect'
import type { DiscordRequest, DiscordRest, DiscordRestError } from './rest.ts'

/** A `DiscordRequest` as RPC carries it: its query as pairs, since `URLSearchParams` doesn't clone. */
export interface RemoteCall extends Omit<DiscordRequest, 'query'> {
  readonly query?: ReadonlyArray<readonly [string, string]>
}

/** How a remote call ended: Discord's answer, or a `DiscordRestError` encoded. */
export type RemoteAnswer =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown }

const RestError = Schema.Union([
  DiscordApiError,
  DiscordPermissionError,
  DiscordRateLimitError,
  RateGuardTrippedError,
])

export const toRemoteCall = ({ query, ...call }: DiscordRequest): RemoteCall => ({
  ...call,
  ...(query === undefined ? {} : { query: [...query] }),
})

export const fromRemoteCall = ({ query, ...call }: RemoteCall): DiscordRequest => ({
  ...call,
  ...(query === undefined
    ? {}
    : { query: new URLSearchParams(query.map(([k, v]): [string, string] => [k, v])) }),
})

/** How a call ended, before it is encoded: Discord's answer, or the error it failed with. */
export type Outcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: DiscordRestError }

/** `call`'s outcome, which never fails. */
export const outcomeOf = <R>(
  call: Effect.Effect<unknown, DiscordRestError, R>,
): Effect.Effect<Outcome, never, R> =>
  Effect.match(call, {
    onSuccess: (value): Outcome => ({ ok: true, value }),
    onFailure: (error): Outcome => ({ ok: false, error }),
  })

/** The error a failed remote answer carries, as the tagged error it was. */
export const restErrorOf = (encoded: unknown): DiscordRestError =>
  Schema.decodeUnknownSync(RestError)(encoded)

/** An outcome as plain data, for the broker to answer with. */
export const remoteAnswer = (outcome: Outcome): RemoteAnswer =>
  outcome.ok ? outcome : { ok: false, error: Schema.encodeSync(RestError)(outcome.error) }

/**
 * A Discord client whose every call goes through `send`, the broker's `agent` method. A broker
 * that can't be reached fails the call as a retryable 503, as an unreachable Discord would.
 */
export const remoteDiscordRest = (
  send: (call: RemoteCall) => Promise<RemoteAnswer>,
): DiscordRest['Service'] => ({
  request: (request) =>
    Effect.tryPromise({
      try: () => send(toRemoteCall(request)),
      catch: () =>
        new DiscordApiError({
          message: "The bot's broker is unavailable. Try again shortly.",
          httpStatus: 503,
          retryable: true,
          issues: [],
        }),
    }).pipe(
      Effect.flatMap((answer) =>
        answer.ok ? Effect.succeed(answer.value) : Effect.fail(restErrorOf(answer.error)),
      ),
    ),
})
