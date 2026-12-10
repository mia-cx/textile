/**
 * The broker: the outbound Worker of the workflows' dispatch namespace, so every `fetch()` a
 * workflow makes arrives here, and the `Bot` Durable Object, one per bot, which holds the bot's
 * token and REST rate limiter and checks each call against the run's grants.
 * apps/docs/research/workers-for-platforms.md has the design.
 */

import { DurableObject } from 'cloudflare:workers'
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { DiscordApiError, McpRequestContext, type Principal } from '@textile/core'
import { createRateLimiter, DiscordRest } from '@textile/discord-api/rest'
import {
  type BrokerOptions,
  EgressBlockedError,
  type ForwardedInteraction,
  makeBroker,
  type ScriptGrants,
  storedKv,
} from '@textile/isolate/cloud'
import { connectStorage } from '@textile/storage'
import { Effect, Redacted } from 'effect'
import { routeSlots } from './slots.ts'
import { importTokenKey, openToken } from './token.ts'

/** What a run may do, which the dispatch Worker reads from storage and passes as `env.run`. */
export interface Run {
  readonly botId: string
  readonly workflowId: string
  readonly grants: ScriptGrants
  /** The interaction the run handles, whose token answers it. */
  readonly interaction?: ForwardedInteraction
}

export interface Env {
  readonly BOT: DurableObjectNamespace<Bot>
  /** The storage Worker, through a service binding. */
  readonly STORAGE: Fetcher
  readonly STORAGE_SECRET: string
  /** The bot hosts' token key, from `deriveVaultKeys`, in base64. */
  readonly BOT_TOKEN_KEY: string
  /** Textile's own zone, which workflows can't reach by URL. */
  readonly PLATFORM_ZONE: string
  /** The outbound parameter the dispatch Worker passes with each run. */
  readonly run?: Run
}

/** Where the Bot objects live: beside storage, and Discord, in eastern North America. */
const LOCATION = 'enam'
/** The `@discordjs/rest` settings agent calls use (`restConfig` in packages/discord-api). */
const REST = { timeoutMs: 15_000, retries: 2, maxRateLimitWaitMs: 10_000 }
const UNAUTHORIZED = 401
const UNAVAILABLE = 503

/** Who a workflow's Discord calls run as, for the REST client's request context. */
const WORKFLOW_PRINCIPAL: Principal = { id: 'workflow', kind: 'discord-bot', scopes: new Set() }

const operations = Effect.runSync(Effect.provide(OperationCatalog, OperationCatalog.layer)).all

/** Operator-facing. Never receives a token or a URL, which can hold an interaction's token. */
// biome-ignore lint/suspicious/noConsole: a Worker logs to the console, which `wrangler tail` shows.
const log = (message: string) => console.warn(message)

export const botOf = (env: Pick<Env, 'BOT'>, botId: string) =>
  env.BOT.get(env.BOT.idFromName(botId), { locationHint: LOCATION })

/** Storage through the service binding; `url` only names the paths. */
export const storageOf = (env: Pick<Env, 'STORAGE' | 'STORAGE_SECRET'>) =>
  connectStorage({
    url: 'https://storage.internal/',
    secret: env.STORAGE_SECRET,
    fetch: (request) => env.STORAGE.fetch(request),
  })

/** A promise made once and shared, then forgotten on failure, so the next caller tries again. */
const retained = <A>(make: () => Promise<A>) => {
  let current: Promise<A> | undefined
  return {
    get: () => {
      if (current !== undefined) return current
      const made = make()
      current = made
      made.catch(() => {
        if (current === made) current = undefined
      })
      return made
    },
    forget: () => {
      current = undefined
    },
  }
}

const isIpLiteral = (hostname: string) =>
  /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith('[')

/**
 * Outbound HTTP to a granted host. A Worker reaches no private network without a VPC binding, so
 * only IP literals and Textile's own zone are refused here. Redirects come back unfollowed, so a
 * `Location` arrives here as a new request and is checked again.
 */
const egress = (zone: string) => (request: Request) => {
  const { hostname } = new URL(request.url)
  if (isIpLiteral(hostname)) {
    return Promise.reject(new EgressBlockedError(`${hostname} is an IP address, not a host name.`))
  }
  if (hostname === zone || hostname.endsWith(`.${zone}`)) {
    return Promise.reject(new EgressBlockedError(`${hostname} is part of Textile itself.`))
  }
  return fetch(new Request(request, { redirect: 'manual' }))
}

/**
 * One bot's broker. Its token is read from storage and opened on first use, kept only in memory,
 * and read again after Discord rejects it. Its `@discordjs/rest` client is the bot's single rate
 * limiter, since the object is a singleton.
 */
export class Bot extends DurableObject<Env> {
  readonly #storage = retained(() => storageOf(this.env))
  #botId = ''
  readonly #token = retained(async () => {
    const bot = await (await this.#storage.get()).loadBot(this.#botId)
    if (bot === undefined) throw new Error(`Bot ${this.#botId} has no stored token.`)
    return openToken(await importTokenKey(this.env.BOT_TOKEN_KEY), this.#botId, bot.sealedToken)
  })
  readonly #user = retained(() =>
    Effect.runPromise(
      this.#discord(`Bot ${this.#botId}`)(
        { method: 'GET', route: '/users/@me', operationFamily: 'user' },
        AbortSignal.timeout(REST.timeoutMs),
      ),
    ),
  )
  readonly #routes = routeSlots()
  readonly #limiter = createRateLimiter(REST)

  /** Each object serves the bot it is named for, which every call names too. */
  #serving(botId: string) {
    this.#botId = botId
  }

  /** Make one Discord call as the bot. A 401 drops the token, so the next call reads it again. */
  #discord(label: string): BrokerOptions['discord'] {
    return (call, signal) =>
      Effect.tryPromise({
        try: () => this.#token.get(),
        // The run sees a 503 it can retry; the operator sees why.
        catch: (cause) => {
          log(`${label}: its token could not be read: ${String(cause)}`)
          return new DiscordApiError({
            message: "The bot's token is unavailable. Try again later.",
            httpStatus: UNAVAILABLE,
            retryable: true,
            issues: [],
          })
        },
      }).pipe(
        Effect.flatMap((token) =>
          Effect.flatMap(DiscordRest, (rest) => rest.request(call)).pipe(
            Effect.provide(DiscordRest.shared(Redacted.make(token), this.#limiter)),
          ),
        ),
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error._tag === 'DiscordApiError' && error.httpStatus === UNAUTHORIZED) {
              this.#token.forget()
            }
          }),
        ),
        // DiscordRest aborts its HTTP request with the request context's signal.
        Effect.provideService(McpRequestContext, {
          requestId: label,
          signal,
          progressToken: undefined,
          notify: undefined,
          principal: WORKFLOW_PRINCIPAL,
        }),
      )
  }

  /**
   * Serve one request a run made, whatever its URL, as `makeBroker` does on a bot host. Without a
   * run's grants it is refused: only the outbound Worker calls this, with what storage lists.
   */
  async serve(request: Request, run: Run | undefined): Promise<Response> {
    if (run === undefined) {
      return Response.json({ code: 0, message: 'Refused: no run.' }, { status: 403 })
    }
    this.#serving(run.botId)
    const label = `Workflow ${run.workflowId} of bot ${run.botId}`
    const storage = await this.#storage.get()
    return makeBroker({
      operations,
      grants: run.grants,
      discord: this.#discord(label),
      ...(run.interaction === undefined ? {} : { interaction: run.interaction }),
      updatePresence: async (presence) => {
        if (!(await storage.setBotPresence(run.botId, JSON.stringify(presence)))) {
          throw new Error('The bot is offline, so it has no presence to set.')
        }
      },
      kv: storedKv(storage, run.workflowId),
      egress: egress(this.env.PLATFORM_ZONE),
      onDenied: ({ method, reason }) => log(`${label}: refused ${method}: ${reason}`),
    })(request)
  }

  /** The bot's own user, which a run's client reports as `client.user`. Read once. */
  user(botId: string): Promise<unknown> {
    this.#serving(botId)
    return this.#user.get()
  }

  /**
   * A lease on one of the bot's route slots for `ttlMs`, the request's deadline, or undefined
   * while `limit` requests already wait or run. It ends at `release` or at its expiry, so a
   * request cancelled before it releases still gives its slot back.
   */
  admit(limit: number, ttlMs: number): string | undefined {
    return this.#routes.admit(limit, ttlMs)
  }

  release(lease: string): void {
    this.#routes.release(lease)
  }
}

/** The outbound Worker: every request a user Worker makes goes to its bot's `Bot` object. */
export default {
  fetch: (request: Request, env: Env): Promise<Response> =>
    env.run === undefined
      ? Promise.resolve(Response.json({ code: 0, message: 'Refused: no run.' }, { status: 403 }))
      : botOf(env, env.run.botId).serve(request, env.run),
}
