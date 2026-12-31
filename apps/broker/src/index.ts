/**
 * The broker: the outbound Worker of the workflows' dispatch namespace, so every `fetch()` a
 * workflow makes arrives here, and the `Bot` Durable Object, one per bot, which holds the bot's
 * token and REST rate limiter and checks each call against the run's grants.
 * apps/docs/research/workers-for-platforms.md has the design.
 */

import { DurableObject, RpcTarget } from 'cloudflare:workers'
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { DiscordApiError, McpRequestContext, type Principal } from '@textile/core'
import { roleOn } from '@textile/discord-api/managers'
import {
  outcomeOf,
  type RemoteAnswer,
  type RemoteCall,
  remoteAnswer,
  restErrorOf,
} from '@textile/discord-api/remote'
import { createRateLimiter, type DiscordRequest, DiscordRest } from '@textile/discord-api/rest'
import {
  ACTIVITY_CLIENT_SECRET,
  AGENT_NAME,
  type BrokerOptions,
  DENIALS_REPORTED,
  type Denial,
  EgressBlockedError,
  type ForwardedInteraction,
  makeBroker,
  redactor,
  type ScriptGrants,
  storedKv,
  storedSchedules,
  withSecrets,
} from '@textile/isolate/cloud'
import {
  connectStorage,
  type RevisionTerms,
  repositoryContext,
  sealContext,
  type TrustedRepository,
} from '@textile/storage'
import { Effect, Redacted } from 'effect'
import { activitySignIn, type Caller, type SignInAnswer, type TokenOwner } from './activity.ts'
import { agentCalls } from './agent.ts'
import { agentSockets, type Connected } from './agent-sockets.ts'
import { devSockets } from './dev-sockets.ts'
import { importKeys, openEnvelope, sealEnvelope } from './envelope.ts'
import { previewTokens } from './previews.ts'
import { servedValues } from './served.ts'
import { routeSlots } from './slots.ts'
import { botTurns } from './turns.ts'

/** A caller's turn in one of a bot's queues. Disposing it, or its caller going away, ends it. */
class Turn extends RpcTarget {
  readonly #end: () => void
  constructor(end: () => void) {
    super()
    this.#end = end
  }
  [Symbol.dispose]() {
    this.#end()
  }
}

/** What a run may do, which the dispatch Worker reads from storage and passes as `env.run`. */
export interface Run {
  /** One run's own ID, which its secret reads and its record's redaction share. */
  readonly runId: string
  readonly botId: string
  readonly workflowId: string
  readonly grants: ScriptGrants
  /** The names of the bot's secrets the revision declared, the only ones the run may read. */
  readonly secrets: ReadonlyArray<string>
  /** The interaction the run handles, whose token answers it. */
  readonly interaction?: ForwardedInteraction
  /** Whose message or interaction the run handles. */
  readonly personId?: string
  /**
   * A one-off `script`, which has no KV, presence, or secrets, or a publish `probe`, which may
   * call nothing. A workflow's run when absent.
   */
  readonly mode?: 'script' | 'probe'
  /**
   * The mark of the token a script's agent call verified, which storage holds by then. A cached
   * token with another mark is read again first, so a reset token is never used after its reset.
   */
  readonly tokenMark?: string
  /** When the run's time is up, in epoch milliseconds: its calls after it are refused. */
  readonly deadline?: number
}

export interface Env {
  readonly BOT: DurableObjectNamespace<Bot>
  /** The storage Worker, through a service binding. */
  readonly STORAGE: Fetcher
  readonly STORAGE_SECRET: string
  /** The bot hosts' token key, from `deriveVaultKeys`, in base64; several, while it is changed. */
  readonly BOT_TOKEN_KEY: string
  /** The bot hosts' workflow secret key, the same way. */
  readonly WORKFLOW_SECRET_KEY: string
  /** Textile's own zone, which workflows can't reach by URL. */
  readonly PLATFORM_ZONE: string
  /** How many tokens Discord hasn't accepted one person may have checked, across all bots. */
  readonly NEW_TOKENS_PER_PERSON: RateLimit
  /** The outbound parameter the dispatch Worker passes with each run. */
  readonly run?: Run
}

/** Where the Bot objects live: beside storage, and Discord, in eastern North America. */
const LOCATION = 'enam'
/** The `@discordjs/rest` settings agent calls use (`restConfig` in packages/discord-api). */
const REST = { timeoutMs: 15_000, retries: 2, maxRateLimitWaitMs: 10_000 }
/**
 * How long the secret values a run read are kept for its record, well past the longest run, an
 * event's 30 seconds, so a record written late still finds them.
 */
const SERVED_TTL_MS = 10 * 60 * 1000
/** Whose agent central connects, as JSON (`Connected` in agent-sockets.ts). */
const CONNECTED_HEADER = 'x-textile-connected'
const UNAUTHORIZED = 401
const UNAVAILABLE = 503
/** The most of a bot's servers Discord lists at once. */
const GUILDS_PER_PAGE = 200
/** The bot's application, which names who manages it. */
const APPLICATION = {
  method: 'GET',
  route: '/applications/@me',
  operationFamily: 'application',
} as const

const unavailable = (message: string) =>
  new DiscordApiError({ message, httpStatus: UNAVAILABLE, retryable: true, issues: [] })
/** What a call gets while the stored token can't be read, as before a bot host stored it. */
const tokenUnavailable = () => unavailable("The bot's token is unavailable. Try again later.")
/** What a read gets that ran into its deadline. */
const tooSlow = () => unavailable('Discord took too long to answer. Try again shortly.')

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
const egress = (zone: string, deadline: AbortSignal | undefined) => (request: Request) => {
  const { hostname } = new URL(request.url)
  if (isIpLiteral(hostname)) {
    return Promise.reject(new EgressBlockedError(`${hostname} is an IP address, not a host name.`))
  }
  if (hostname === zone || hostname.endsWith(`.${zone}`)) {
    return Promise.reject(new EgressBlockedError(`${hostname} is part of Textile itself.`))
  }
  const signal =
    deadline === undefined ? request.signal : AbortSignal.any([request.signal, deadline])
  return fetch(new Request(request, { redirect: 'manual', signal }))
}

/**
 * One bot's broker. Its token is read from storage and opened on first use, kept only in memory,
 * and read again after Discord rejects it. Its `@discordjs/rest` client is the bot's single rate
 * limiter, since the object is a singleton.
 */
export class Bot extends DurableObject<Env> {
  readonly #storage = retained(() => storageOf(this.env))
  #botId = ''
  /** The mark of the token `#token` holds, as storage gave it, once it has read one. */
  #tokenMark: string | null | undefined
  readonly #token = retained(async () => {
    const bot = await (await this.#storage.get()).loadBot(this.#botId)
    if (bot === undefined) throw new Error(`Bot ${this.#botId} has no stored token.`)
    const keys = await importKeys(this.env.BOT_TOKEN_KEY)
    const token = await openEnvelope(
      keys,
      this.#botId,
      bot.sealedToken,
      `Bot ${this.#botId}'s token`,
    )
    this.#tokenMark = bot.tokenMark
    return token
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
  readonly #served = servedValues()
  readonly #denied = servedValues<Denial>()
  readonly #previews = previewTokens()
  readonly #limiter = createRateLimiter(REST)
  /** Agents' calls through central, on the same buckets as the bot's workflows. */
  readonly #agent = agentCalls(this.#limiter, REST, this.env.NEW_TOKENS_PER_PERSON)
  readonly #turns = botTurns()
  /** Whether a socket's person and login may still use the bot. */
  readonly #stands = async ({ userId, grantId, byGrant }: Connected) => {
    // Any read failing fails this message, and the socket stays.
    const storage = await this.#storage.get()
    if (!(await storage.isAllowedUser(userId))) return false
    if (grantId === undefined) return true
    if (!(await storage.useClientGrant(grantId, userId))) return false
    return byGrant !== true || roleOn(await this.application(this.#botId), userId) === 'manage'
  }
  /** The agents people keep connected to the bot, which its workflows reach by name. */
  readonly #connected = agentSockets(this.ctx, this.#stands)
  /** The bot's workflows that people run on their own computers. */
  readonly #developed = devSockets(this.ctx, this.#stands, (request, run) =>
    this.serve(request, run),
  )
  /** The read of the bot's application under way, which every caller meanwhile shares. */
  #reading: Promise<RemoteAnswer> | undefined
  /** The bot's Activity sign-in: its OAuth2 budget, and whom tokens belong to, kept briefly. */
  #activitySignIn: ReturnType<typeof activitySignIn> | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // Answered without waking the object, so an agent can tell a dead connection by itself.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  /**
   * Open an agent's WebSocket at `/agents/<name>`, or a developed workflow's at
   * `/agents/dev/<workflow>`, for the person central names in `CONNECTED_HEADER`. Only central's
   * binding reaches it, once it checked their login and that they may act as the bot, by its token or
   * their agent's grant.
   */
  async fetch(request: Request): Promise<Response> {
    const connected = request.headers.get(CONNECTED_HEADER)
    const [, , name = '', workflow] = new URL(request.url).pathname.split('/')
    if (connected === null || !AGENT_NAME.test(name)) return new Response(null, { status: 404 })
    const { botId, ...person }: Connected & { readonly botId: string } = JSON.parse(connected)
    if (workflow === undefined) return this.#connected.accept(name, person)
    const storage = await this.#storage.get()
    if (!(await storage.setDeveloped(botId, workflow, person.userId))) {
      return Response.json({ error: 'workflow_not_enabled' }, { status: 409 })
    }
    return this.#developed.accept({ ...person, botId, workflow })
  }

  /** Called by workerd, for a message on any agent's or developer's socket. */
  async webSocketMessage(socket: WorkerWebSocket, data: string | ArrayBuffer): Promise<void> {
    if (this.#developed.owns(socket)) await this.#developed.message(socket, data)
    else this.#connected.confirmed(data)
  }

  /** Called by workerd, once a socket closed. */
  async webSocketClose(socket: WorkerWebSocket): Promise<void> {
    if (!this.#developed.owns(socket)) return
    const left = this.#developed.closed(socket)
    if (left === undefined) return
    await (await this.#storage.get()).setDeveloped(left.botId, left.workflow, null)
  }

  /** As `webSocketClose`, for a connection that broke. */
  webSocketError(socket: WorkerWebSocket): Promise<void> {
    return this.webSocketClose(socket)
  }

  /**
   * Run `workflow` on the computer of whoever develops it, on `input` as JSON, and resolve what it
   * reported, or undefined, having run nothing, while nobody does. Only the dispatch Worker calls it,
   * with the run it would give the workflow's user Worker.
   */
  develop(workflow: string, run: Run, input: string): Promise<string | undefined> {
    this.#serving(run.botId)
    return this.#developed.run(workflow, run, input)
  }

  /** Each object serves the bot it is named for, which every call names too. */
  #serving(botId: string) {
    this.#botId = botId
  }

  /**
   * Make Discord calls as the bot's stored token, or as `agent` asks: the agent's token this
   * object accepted, or else the stored one only if its mark is the agent's. One Discord refuses is
   * read again from storage, so a token replaced since this object read it works at once.
   */
  #discord(
    label: string,
    agent?: { readonly mark: string; readonly token: string | undefined },
  ): BrokerOptions['discord'] {
    const tokenFor = async () => {
      if (agent?.token !== undefined) return agent.token
      const token = await this.#token.get()
      // Storage doesn't hold the agent's token yet, as just after a reset: never act as another.
      // A token stored before marks existed has none; bot hosts mark it as they load it.
      if (agent !== undefined && this.#tokenMark != null && this.#tokenMark !== agent.mark) {
        throw new Error("the stored token isn't the one the agent's call was checked with")
      }
      return token
    }
    const read = Effect.tryPromise({
      try: tokenFor,
      // The run sees a 503 it can retry; the operator sees why.
      catch: (cause) => {
        log(`${label}: its token could not be read: ${String(cause)}`)
        return tokenUnavailable()
      },
    })
    const send = (call: DiscordRequest, token: string) =>
      Effect.flatMap(DiscordRest, (rest) => rest.request(call)).pipe(
        Effect.provide(DiscordRest.shared(Redacted.make(token), this.#limiter)),
      )
    return (call, signal) =>
      read.pipe(
        Effect.flatMap((token) =>
          send(call, token).pipe(
            Effect.catch((error) => {
              if (error._tag !== 'DiscordApiError' || error.httpStatus !== UNAUTHORIZED) {
                return Effect.fail(error)
              }
              this.#token.forget()
              return read.pipe(
                Effect.orElseSucceed(() => token),
                Effect.flatMap((current) =>
                  current === token ? Effect.fail(error) : send(call, current),
                ),
              )
            }),
          ),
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
    // Its caller stopped waiting, and reported it timed out: the run must not act on after that.
    if (run.deadline !== undefined && Date.now() > run.deadline) {
      return Response.json(
        { code: 0, message: 'Refused: the run is past its deadline.' },
        { status: 403 },
      )
    }
    // A script runs as the token its agent call was verified with: the one central's check left
    // here, or else the one stored by then, read again if a cached other one is stale.
    const agentToken =
      run.tokenMark === undefined ? undefined : this.#agent.tokenWith(run.tokenMark)
    if (
      agentToken === undefined &&
      run.tokenMark !== undefined &&
      this.#tokenMark !== run.tokenMark
    ) {
      this.#token.forget()
      this.#tokenMark = undefined
    }
    // As on a bot host, a workflow calls nothing while it loads.
    if (run.mode === 'probe') {
      return Response.json(
        { code: 0, message: 'A workflow calls Discord only from its listeners.' },
        { status: 403 },
      )
    }
    this.#serving(run.botId)
    const script = run.mode === 'script'
    const label = script
      ? `A script of bot ${run.botId}`
      : `Workflow ${run.workflowId} of bot ${run.botId}`
    const storage = await this.#storage.get()
    // A call that passed the check above can still wait, as in the bot's rate-limit queue. This
    // aborts it at the deadline wherever it waits, so it is never sent after the run timed out:
    // `@discordjs/rest` drops a queued request whose signal fired, and checks again as it sends.
    const deadline =
      run.deadline === undefined
        ? undefined
        : AbortSignal.timeout(Math.max(0, run.deadline - Date.now()))
    const discord = this.#discord(
      label,
      run.tokenMark === undefined ? undefined : { mark: run.tokenMark, token: agentToken },
    )
    const broker = makeBroker({
      operations,
      grants: run.grants,
      discord: (call, signal) =>
        discord(call, deadline === undefined ? signal : AbortSignal.any([signal, deadline])),
      ...(run.interaction === undefined ? {} : { interaction: run.interaction }),
      ...(run.personId === undefined ? {} : { personId: run.personId }),
      // A script, as on a bot host, has no KV or schedules and sets no presence, which belong to
      // workflows.
      ...(script
        ? {}
        : {
            updatePresence: async (presence) => {
              if (!(await storage.setBotPresence(run.botId, JSON.stringify(presence)))) {
                throw new Error('The bot is offline, so it has no presence to set.')
              }
            },
            kv: storedKv(storage, run.workflowId),
            schedules: storedSchedules(storage, run.workflowId),
            agents: this.#connected,
          }),
      egress: egress(this.env.PLATFORM_ZONE, deadline),
      onDenied: (denial) => {
        log(`${label}: refused ${denial.method}: ${denial.reason}`)
        // Its agent is told, as on a bot host, so it can grant what the script needs.
        if (script) this.#denied.of(run.runId, SERVED_TTL_MS).push(denial)
      },
    })
    // Each read loads afresh, so a secret set since the last one is read as it now is. What the
    // run read is kept, by run, for `redact` to take when the run's record is written.
    return withSecrets(
      broker,
      run.secrets,
      () => this.#secretsOf(run.botId, run.secrets),
      this.#served.of(run.runId, SERVED_TTL_MS),
      (error) => log(`${label}: its secrets did not load: ${String(error)}`),
    )(request)
  }

  /**
   * Wait for this bot's turn in `queue`, then hold it until the returned turn is disposed, its
   * caller goes away, or `holdMs` passes. Central takes one around each script and publish probe,
   * so they run one at a time per bot, as a bot host runs them.
   */
  async turn(queue: string, holdMs: number): Promise<Turn> {
    return new Turn(await this.#turns.take(queue, holdMs))
  }

  /**
   * Seal `value` with the secret key and store it as the bot's secret `name`, replacing any value
   * it had, for an agent's `discord_secret_set` through central, which holds no key. Only central's
   * binding calls it; no run's request reaches it.
   */
  async setSecret(botId: string, name: string, value: string): Promise<void> {
    this.#serving(botId)
    const keys = await importKeys(this.env.WORKFLOW_SECRET_KEY)
    const sealed = await sealEnvelope(keys, `secret:${botId}:${name}`, value)
    await (await this.#storage.get()).storeSealedSecret(botId, name, sealed)
  }

  /**
   * Seal a revision's terms with the secret key, as central publishes it. Only central's binding
   * calls it, with the terms it published; no run's request reaches it.
   */
  async sealTerms(
    botId: string,
    workflowId: string,
    revision: number,
    terms: RevisionTerms,
  ): Promise<string> {
    this.#serving(botId)
    const keys = await importKeys(this.env.WORKFLOW_SECRET_KEY)
    return sealEnvelope(keys, sealContext({ botId, workflowId, revision }), JSON.stringify(terms))
  }

  /** The terms in a revision's seal, or undefined when it isn't that revision's. */
  async openTerms(
    botId: string,
    workflowId: string,
    revision: number,
    seal: string,
  ): Promise<RevisionTerms | undefined> {
    this.#serving(botId)
    const keys = await importKeys(this.env.WORKFLOW_SECRET_KEY)
    const context = sealContext({ botId, workflowId, revision })
    try {
      return JSON.parse(await openEnvelope(keys, context, seal, `The seal of ${context}`))
    } catch (error) {
      log(String(error))
      return undefined
    }
  }

  /**
   * Seal a repository a person trusts with the secret key, as entry `id`. Only central's binding
   * calls it, for someone who manages the bot; no run's request reaches it.
   */
  async sealRepository(botId: string, id: string, trusted: TrustedRepository): Promise<string> {
    this.#serving(botId)
    const keys = await importKeys(this.env.WORKFLOW_SECRET_KEY)
    return sealEnvelope(keys, repositoryContext(botId, id), JSON.stringify(trusted))
  }

  /** The repository in entry `id`'s seal, or undefined when it isn't that entry's. */
  async openRepository(
    botId: string,
    id: string,
    seal: string,
  ): Promise<TrustedRepository | undefined> {
    this.#serving(botId)
    const keys = await importKeys(this.env.WORKFLOW_SECRET_KEY)
    const context = repositoryContext(botId, id)
    try {
      return JSON.parse(await openEnvelope(keys, context, seal, `The seal of ${context}`))
    } catch (error) {
      log(String(error))
      return undefined
    }
  }

  /** The bot's secrets among `names` that are set, opened with the secret key. */
  async #secretsOf(botId: string, names: ReadonlyArray<string>) {
    if (names.length === 0) return new Map<string, string>()
    const sealed = await (await this.#storage.get()).loadSealedSecrets(botId, names)
    const keys = await importKeys(this.env.WORKFLOW_SECRET_KEY)
    return new Map(
      await Promise.all(
        sealed.map(
          async ({ name, sealedValue }) =>
            [
              name,
              // As the bot hosts' vault seals it (`secretContext` in packages/bot-host).
              await openEnvelope(
                keys,
                `secret:${botId}:${name}`,
                sealedValue,
                `Bot ${botId}'s secret ${name}`,
              ),
            ] as const,
        ),
      ),
    )
  }

  /**
   * `texts` without the secret values run `runId` read, nor the current values of the bot's
   * secrets among `names`, as a bot host redacts a run's error and logs before recording them. The
   * values never leave this object, and the run's are forgotten here.
   */
  /** The calls script run `runId` was refused, at most `DENIALS_REPORTED`, forgotten as handed over. */
  denials(botId: string, runId: string): ReadonlyArray<Denial> {
    this.#serving(botId)
    return this.#denied.take(runId).slice(0, DENIALS_REPORTED)
  }

  async redact(
    botId: string,
    runId: string,
    names: ReadonlyArray<string>,
    texts: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<string>> {
    this.#serving(botId)
    const read = this.#served.take(runId)
    const current = (await this.#secretsOf(botId, names)).values()
    const redact = redactor([...new Set([...read, ...current])])
    return texts.map(redact)
  }

  /**
   * Trade the code a Discord Activity's client got from `authorize()` for an access token, with
   * the client secret the bot keeps as its secret `ACTIVITY_CLIENT_SECRET`. The secret never
   * leaves this object.
   */
  async signIn(botId: string, code: unknown, caller?: Caller): Promise<SignInAnswer> {
    this.#serving(botId)
    const secret = (await this.#secretsOf(botId, [ACTIVITY_CLIENT_SECRET])).get(
      ACTIVITY_CLIENT_SECRET,
    )
    if (secret === undefined) {
      return {
        status: 500,
        body: {
          error: 'client_secret_missing',
          message: `The bot has no ${ACTIVITY_CLIENT_SECRET} secret. Set the application's OAuth2 client secret with discord_secret_set.`,
        },
      }
    }
    return this.#activity(botId).exchange(secret, code, caller)
  }

  /** Whom an Activity's access token belongs to, or that it is invalid, or when to ask again. */
  activityUser(botId: string, token: string, caller?: Caller): Promise<TokenOwner> {
    this.#serving(botId)
    return this.#activity(botId).owner(token, caller)
  }

  /** The bot's Activity sign-in, made once, so its OAuth2 budget and known tokens are the bot's. */
  #activity(botId: string) {
    this.#activitySignIn ??= activitySignIn(botId)
    return this.#activitySignIn
  }

  /**
   * Check an agent's bot token with Discord, as a bot host does before it runs an MCP request:
   * the bot's user, or why it's refused. Only central calls it (`agent.ts`).
   */
  verifyAgent(botId: string, token: string, personId: string | undefined): Promise<RemoteAnswer> {
    this.#serving(botId)
    return this.#agent.verify(botId, token, { personId })
  }

  /** One Discord call as a token `personId` sent. Only central calls it. */
  agent(
    botId: string,
    token: string,
    call: RemoteCall,
    personId: string | undefined,
  ): Promise<RemoteAnswer> {
    this.#serving(botId)
    return this.#agent.call(botId, token, call, { personId })
  }

  /**
   * One Discord call as the bot's stored token, for an agent that brought none. Central calls it
   * only for an agent whose grant names the bot and whose person manages it (apps/auth/src/acting.ts).
   */
  agentAsStored(botId: string, call: RemoteCall): Promise<RemoteAnswer> {
    this.#serving(botId)
    return this.#asStored(botId, call)
  }

  /**
   * Make `call` as the stored token. One Discord refuses is read again from storage, so a token
   * replaced since this object read it works at once. Rejects once `signal` aborts.
   */
  async #asStored(botId: string, call: RemoteCall, signal?: AbortSignal): Promise<RemoteAnswer> {
    const read = () =>
      this.#token.get().catch((cause: unknown) => {
        log(`Bot ${botId}: its token could not be read: ${String(cause)}`)
        return undefined
      })
    const token = await read()
    if (token === undefined) return remoteAnswer({ ok: false, error: tokenUnavailable() })
    const answer = await this.#agent.call(botId, token, call, 'stored', signal)
    if (answer.ok) return answer
    const error = restErrorOf(answer.error)
    if (error._tag !== 'DiscordApiError' || error.httpStatus !== UNAUTHORIZED) return answer
    this.#token.forget()
    const current = await read()
    return current === undefined || current === token
      ? answer
      : this.#agent.call(botId, current, call, 'stored', signal)
  }

  /** The bot's own user, which a run's client reports as `client.user`. Read once. */
  user(botId: string): Promise<unknown> {
    this.#serving(botId)
    return this.#user.get()
  }

  /** Discord's answer to a `GET` of `route`, or undefined where the bot may not or can't find it. */
  async #read(
    route: DiscordRequest['route'],
    operationFamily: string,
    query?: Record<string, string>,
  ) {
    const read = await Effect.runPromise(
      outcomeOf(
        this.#discord(`Bot ${this.#botId}`)(
          {
            method: 'GET',
            route,
            operationFamily,
            ...(query === undefined ? {} : { query: new URLSearchParams(query) }),
          },
          AbortSignal.timeout(REST.timeoutMs),
        ),
      ),
    )
    if (read.ok) return read.value
    const { error } = read
    if (error._tag === 'DiscordApiError' && [403, 404].includes(error.httpStatus ?? 0))
      return undefined
    throw error
  }

  /**
   * Which of the servers `guildIds` the bot is in now. Discord lists a bot's servers by ID, so a
   * page starts at the first one still in question: never more pages than servers asked about.
   */
  async serversAmong(botId: string, guildIds: ReadonlyArray<string>) {
    this.#serving(botId)
    const found: string[] = []
    let left = guildIds.toSorted((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
    for (let first = left[0]; first !== undefined; first = left[0]) {
      const page = (await this.#read('/users/@me/guilds', 'user', {
        after: String(BigInt(first) - 1n),
        limit: String(GUILDS_PER_PAGE),
      })) as ReadonlyArray<{ readonly id: string }> | undefined
      const ids = (page ?? []).map(({ id }) => id)
      found.push(...left.filter((id) => ids.includes(id)))
      const last = ids.at(-1)
      if (last === undefined || ids.length < GUILDS_PER_PAGE) break
      left = left.filter((id) => BigInt(id) > BigInt(last))
    }
    return found
  }

  /**
   * Server `guildId` with its roles and channels, and its member `userId`, as Discord has them
   * now, or undefined when the bot or the person isn't in it. Never kept, so what a member may do
   * is always judged on what they are at that moment.
   */
  async server(botId: string, guildId: string, userId: string) {
    // Asked first, since Discord counts what a bot is refused against it.
    if ((await this.serversAmong(botId, [guildId])).length === 0) return undefined
    const [guild, member, channels] = await Promise.all([
      this.#read(`/guilds/${guildId}`, 'guild'),
      this.#read(`/guilds/${guildId}/members/${userId}`, 'guild'),
      this.#read(`/guilds/${guildId}/channels`, 'guild'),
    ])
    if (guild === undefined || member === undefined || channels === undefined) return undefined
    return { guild, member, channels }
  }

  /**
   * The bot's application as its stored token reads it now: who manages it, and the flags that
   * decide whether Discord allows its privileged intents. Read each time, since the owner changes
   * both in the Portal. Callers at the same moment share one read, so a crowd of agents, even ones
   * about to be refused, takes one place in the bot's queue. It ends with the call, never a cache,
   * and at its deadline, since a rate limit that keeps repeating would hold every one of them.
   */
  readApplication(botId: string): Promise<RemoteAnswer> {
    this.#serving(botId)
    const read = async () => {
      const deadline = AbortSignal.timeout(REST.timeoutMs)
      try {
        return await this.#asStored(botId, APPLICATION, deadline)
      } catch (error) {
        if (!deadline.aborted) throw error
        return remoteAnswer({ ok: false, error: tooSlow() })
      } finally {
        this.#reading = undefined
      }
    }
    this.#reading ??= read()
    return this.#reading
  }

  /** As `readApplication`, throwing when it can't be read. */
  async application(botId: string): Promise<unknown> {
    const answer = await this.readApplication(botId)
    if (!answer.ok) throw restErrorOf(answer.error)
    return answer.value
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

  /**
   * A one-use token for the database write `binding` names, valid for `ttlMs`. The object is the
   * bot's singleton, so a token issued for one bot never spends against another's database.
   */
  async preview(binding: string, ttlMs: number) {
    return this.#previews.issue(binding, ttlMs)
  }

  /** Spend a preview token: undefined when it stands for `binding`, or why it doesn't. */
  async redeem(token: string, binding: string) {
    return this.#previews.redeem(token, binding)
  }
}

/** The outbound Worker: every request a user Worker makes goes to its bot's `Bot` object. */
export default {
  fetch: (request: Request, env: Env): Promise<Response> =>
    env.run === undefined
      ? Promise.resolve(Response.json({ code: 0, message: 'Refused: no run.' }, { status: 403 }))
      : botOf(env, env.run.botId).serve(request, env.run),
}
