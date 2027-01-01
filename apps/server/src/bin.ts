#!/usr/bin/env node
import { createServer, type IncomingMessage } from 'node:http'
import { hostname } from 'node:os'
import type { Duplex } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { NodeRuntime } from '@effect/platform-node'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import {
  type BotRuntimes,
  createBotRuntimes,
  createGatewayCache,
  createHandoff,
  createSecretVault,
  createTokenVault,
  DEFAULT_CACHE_BYTES,
  type Handoff,
  parseVaultKeys,
  resealStoredEnvelopes,
  systemClock,
} from '@textile/bot-host'
import { ConfigurationError } from '@textile/core'
import { roleOn } from '@textile/discord-api/managers'
import {
  DiscordRest,
  OperationCatalog,
  RateGuard,
  type RestConfig,
} from '@textile/discord-api/relay'
import {
  dispatchedScripts,
  makeIsolateHost,
  makeWorkflowHost,
  remoteBundler,
  remoteDispatch,
  type WorkflowEvent,
  type WorkflowHost,
} from '@textile/isolate'
import { communityConfig } from '@textile/login'
import { connectStorage } from '@textile/storage'
import { Cause, Config, Effect, Layer, Logger, Redacted } from 'effect'
import { checkPublicExposure } from './public-exposure.ts'
import {
  type BotLimiters,
  buildRelayServer,
  createBotLimiters,
  createExecutor,
  createRelay,
  createTokenCheck,
  relayRuntime,
} from './relay.ts'
import { ownerOf } from './router.ts'
import { nodeListener } from './routes.ts'
import {
  createBotHost,
  forwardRoutesToBotHosts,
  forwardToBotHosts,
  forwardVoiceToBotHosts,
  recordAgentCalls,
  routeDispatches,
} from './tiers.ts'
import { createVoiceUpgrade, type VoiceUpgradeOptions } from './voice.ts'

const StderrLogging = Layer.succeed(Logger.LogToStderr)(true)
const csv = (value: string) =>
  value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)

/** Where this process sits among the bot hosts sharing the database. */
interface Placement {
  /** This host's name among them, such as its URL. */
  readonly self: string
  readonly hostCount: number
  /** Whether this host's list makes it the bot's REST owner, which restores its workflows. */
  readonly owns: (botId: string) => boolean
  /**
   * Where the workflow events of this host's shards run: on the bot's REST owner, so their calls
   * share its one rate limiter.
   */
  readonly route: (local: { readonly bots: BotRuntimes; readonly workflows: WorkflowHost }) => ((
    event: WorkflowEvent,
  ) => void) & {
    /** Resolves once every event is with whoever runs it. Without it, each is at once. */
    readonly settled?: () => Promise<void>
  }
  /**
   * Whether a bot's REST calls stop once this host loses the bot's REST lease. Bot hosts fence
   * them; one process serving every bot has nobody to hand a bot to.
   */
  readonly fenced: boolean
  /** Opens the tokens central records agent calls with, so this host brings their bots online. */
  readonly handoff?: Handoff
}

/**
 * How long a stopping host finishes the events it accepted, within the 10 seconds its leases last
 * and Docker waits before it kills a container.
 */
const DRAIN_MS = 8_000

/** STORAGE_URL, or '' when this process runs without the storage Worker. */
const storageUrl = Config.string('STORAGE_URL').pipe(Config.withDefault(''))

/** Connect to the storage Worker at `url`, until the program stops. */
const connectStorageWorker = (url: string) =>
  Effect.gen(function* () {
    const secret = Redacted.value(yield* Config.redacted('STORAGE_SECRET'))
    // The Cloudflare Access service token, where Access guards the storage Worker.
    const clientId = yield* Config.string('STORAGE_ACCESS_CLIENT_ID').pipe(Config.withDefault(''))
    const clientSecret = Redacted.value(
      yield* Config.redacted('STORAGE_ACCESS_CLIENT_SECRET').pipe(
        Config.withDefault(Redacted.make('')),
      ),
    )
    if ((clientId === '') !== (clientSecret === '')) {
      return yield* Effect.fail(
        new ConfigurationError({
          variable: clientId === '' ? 'STORAGE_ACCESS_CLIENT_ID' : 'STORAGE_ACCESS_CLIENT_SECRET',
          message: 'STORAGE_ACCESS_CLIENT_ID and STORAGE_ACCESS_CLIENT_SECRET go together.',
        }),
      )
    }
    return yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          connectStorage({
            url,
            secret,
            ...(clientId !== '' && { access: { clientId, clientSecret } }),
          }),
        catch: (cause) =>
          new ConfigurationError({
            variable: 'STORAGE_URL',
            message: `STORAGE_URL: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      }),
      (storage) => Effect.promise(() => storage.close()),
    )
  })

/**
 * The bundling Worker at BUNDLER_URL, which publishing calls so this host never bundles; without
 * it, this process bundles, as in local development.
 */
const configuredBundler = Effect.gen(function* () {
  const url = yield* Config.string('BUNDLER_URL').pipe(Config.withDefault(''))
  if (url === '') return undefined
  const secret = Redacted.value(yield* Config.redacted('BUNDLER_SECRET'))
  return remoteBundler({ url, secret })
})

/**
 * The dispatch Worker at WORKFLOW_DISPATCH_URL, which runs workflows' Gateway events as user
 * Workers and fires their schedules; without it, this process runs both in workerd. Access, where
 * it guards the dispatch Worker, admits the storage Worker's service token.
 */
const configuredDispatch = Effect.gen(function* () {
  const url = yield* Config.string('WORKFLOW_DISPATCH_URL').pipe(Config.withDefault(''))
  if (url === '') return undefined
  const secret = Redacted.value(yield* Config.redacted('DISPATCH_SECRET'))
  const clientId = yield* Config.string('STORAGE_ACCESS_CLIENT_ID').pipe(Config.withDefault(''))
  const clientSecret = Redacted.value(
    yield* Config.redacted('STORAGE_ACCESS_CLIENT_SECRET').pipe(
      Config.withDefault(Redacted.make('')),
    ),
  )
  return remoteDispatch({
    url,
    secret,
    ...(clientId !== '' && { access: { clientId, clientSecret } }),
  })
})

/**
 * Bot hosting keeps bots online, stores their tokens and Gateway sessions, and runs their
 * workflows. It starts only with the storage Worker and an allowlist naming who may use it; otherwise the
 * process stays a plain relay.
 */
const startBotHosting = (
  allowedUserIds: ReadonlyArray<string> | undefined,
  rest: Omit<RestConfig, 'token'>,
  placement: Placement,
) =>
  Effect.gen(function* () {
    const url = yield* storageUrl
    if (url === '') return undefined
    if (allowedUserIds === undefined || allowedUserIds.length === 0) {
      yield* Effect.logWarning(
        'Bot hosting is off: it needs DISCORD_OAUTH_ALLOWED_USER_IDS to list allowed users. Serving the relay only.',
      )
      return undefined
    }
    const vaultKeyError = (cause: unknown) =>
      new ConfigurationError({
        variable: 'TOKEN_VAULT_KEY',
        message: cause instanceof Error ? cause.message : String(cause),
      })
    const vaultKeys = Redacted.value(yield* Config.redacted('TOKEN_VAULT_KEY'))
    const { key: vaultKey, alsoOpens } = yield* Effect.try({
      try: () => parseVaultKeys(vaultKeys),
      catch: vaultKeyError,
    })
    // On once every bot host runs a version that opens envelopes under the derived keys.
    const vaultDerivedKeys = yield* Config.boolean('TOKEN_VAULT_DERIVED_KEYS').pipe(
      Config.withDefault(false),
    )
    // Each bot's Gateway cache, which workflows' events carry slices of. Zero turns it off.
    const cacheBytes = yield* Config.int('GATEWAY_CACHE_BYTES').pipe(
      Config.withDefault(DEFAULT_CACHE_BYTES),
    )
    const storage = yield* connectStorageWorker(url)
    const bundler = yield* configuredBundler
    const dispatch = yield* configuredDispatch
    // The dispatch Worker's hostname for Discord Activities, which only it serves.
    const activityHost = yield* Config.string('ACTIVITY_HOST').pipe(Config.withDefault(''))
    const context = yield* Effect.context<never>()
    const log = (message: string) => Effect.runForkWith(context)(Effect.log(message))
    const vaultOptions = { derivedKeys: vaultDerivedKeys, alsoOpens, log }
    const vault = createTokenVault(vaultKey, storage, vaultOptions)
    // A host that can't open an online bot's token could run none of its share of the bots, and yet
    // keep the other host from them. Stopping here stops the rollout too, and leaves them to it.
    yield* Effect.tryPromise({ try: () => vault.loadOnline(), catch: vaultKeyError })
    yield* Effect.log(
      `TOKEN_VAULT_KEY holds ${1 + alsoOpens.length} vault key(s); the first seals.`,
    )
    if (vaultDerivedKeys || alsoOpens.length > 0) {
      // In the background, so the broker can open every stored token and secret without waiting
      // for this host to read it first, and a key being replaced ends up sealing nothing.
      resealStoredEnvelopes(vaultKey, storage, vaultOptions).then(
        ({ resealed, left, tokenKeyId, secretKeyId }) =>
          log(
            left === 0
              ? `Sealed ${resealed} stored tokens and secrets again. Every token is under key ${tokenKeyId}, and every secret under key ${secretKeyId}.`
              : `Sealed ${resealed} stored tokens and secrets again. ${left} are still not under keys ${tokenKeyId} and ${secretKeyId}: restart a bot host to try them again.`,
          ),
        (error: unknown) =>
          log(`Stored tokens and secrets were not sealed again: ${String(error)}`),
      )
    }
    const catalog = yield* Effect.provide(OperationCatalog, OperationCatalog.layer)
    // A bot's agent requests and workflows share its one rate limiter.
    // The limiters ask the runtimes, created next, whether this host still serves a bot.
    let serving: BotRuntimes | undefined
    const limiters = createBotLimiters(
      rest,
      fetch,
      placement.fenced ? (botId) => serving?.serves(botId) ?? false : undefined,
    )
    // With the dispatch Worker, this host runs no agent code. Without it, scripts and workflows
    // share this host's workerd slots.
    const execution = dispatch === undefined ? { isolates: makeIsolateHost() } : { dispatch }
    // The runtimes hand events to the workflow host, which needs the runtimes in turn.
    let route: ((event: WorkflowEvent) => void) | undefined
    let reload: ((botId: string | undefined) => void) | undefined
    let drain = async () => {}
    const { bots, workflows } = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const bots: BotRuntimes = createBotRuntimes({
          vault,
          storage,
          clock: systemClock,
          log,
          self: placement.self,
          hostCount: placement.hostCount,
          owns: placement.owns,
          ...(placement.handoff && { handoff: placement.handoff }),
          cache: createGatewayCache({ maxBytes: cacheBytes }),
          onDispatch: (botId, t, d, slice, id) => {
            const token = bots.tokenOf(botId)
            if (route === undefined || token === undefined) return
            if (typeof d !== 'object' || d === null) return
            const dispatch = { t, d: d as Record<string, unknown> }
            route({ botId, token, dispatch, ...(slice && { slice }), ...(id && { id }) })
          },
          // A workflow enabled, disabled, or deleted elsewhere, such as by central on Cloudflare.
          onWorkflowsChanged: (botId) => reload?.(botId),
          drain: () => drain(),
        })
        serving = bots
        const workflows = makeWorkflowHost({
          ...execution,
          storage,
          // Schedules and routes act for a bot only while this host holds its REST lease.
          bots: {
            ...bots,
            tokenOf: (botId) => (bots.serves(botId) ? bots.tokenOf(botId) : undefined),
          },
          clock: systemClock,
          operations: catalog.all,
          ...(bundler && { bundler }),
          ...(activityHost !== '' && { activityHost }),
          rest: limiters.lend,
          secrets: createSecretVault(vaultKey, storage, vaultOptions),
          log,
        })
        const routed = placement.route({ bots, workflows })
        route = routed
        drain = async () => {
          const finished = async () => {
            // Closing the schedules waits for storage, so it counts towards the limit too.
            await workflows.close()
            await routed.settled?.()
            await workflows.settled()
            return true
          }
          if (!(await Promise.race([finished(), sleep(DRAIN_MS, false, { ref: false })]))) {
            log(`Stopping with events still running after ${DRAIN_MS / 1000} seconds.`)
          }
        }
        reload = (botId) =>
          void workflows
            .reload(botId)
            .catch((error: unknown) =>
              log(`Workflows changed elsewhere were not read again: ${String(error)}`),
            )
        return { bots, workflows }
      }),
      ({ bots, workflows }) =>
        Effect.promise(async () => {
          // No tick fires for a bot that is going offline. The drain waits for this, up to its limit.
          void workflows.close()
          await bots.close()
        }),
    )
    // Brings the bots with enabled workflows online, wherever their shards run. After the
    // release above is in place, so a restore that fails partway still closes what it started.
    yield* Effect.promise(() => workflows.restore(placement.owns))
    return {
      bots,
      workflows,
      limiters,
      grantStands: (grantId: string, userId: string) =>
        storage.useClientGrant(grantId, userId).catch((error: unknown) => {
          log(`An open voice socket's client grant was not checked: ${String(error)}`)
          return undefined
        }),
      allows: (userId: string) =>
        storage.isAllowedUser(userId).catch((error: unknown) => {
          log(`An open voice socket's person was not checked with the allowlist: ${String(error)}`)
          return undefined
        }),
      manages: async (botId: string, userId: string) => {
        try {
          const token = await bots.storedToken(botId)
          if (token === undefined) return undefined
          const { client, release } = limiters.lend(botId, Redacted.make(token))
          try {
            const application = await Effect.runPromise(
              client.request({
                method: 'GET',
                route: '/applications/@me',
                operationFamily: 'application',
              }),
            )
            return roleOn(application, userId) === 'manage'
          } finally {
            release()
          }
        } catch (error) {
          log(
            `Who manages bot ${botId}, which has an open voice socket, was not read: ${String(error)}`,
          )
          return undefined
        }
      },
      ...(execution.dispatch === undefined
        ? { isolates: execution.isolates }
        : { scriptDispatch: dispatchedScripts(execution.dispatch) }),
    }
  })

/** Undefined allows any human. */
const allowedUsers = Config.string('DISCORD_OAUTH_ALLOWED_USER_IDS').pipe(
  Config.withDefault('*'),
  Config.map((ids) => (ids === '*' ? undefined : csv(ids))),
)

const BOT_HOST_SECRET_MIN_LENGTH = 32

const origin = (url: string) => {
  const parsed = URL.canParse(url) ? new URL(url) : undefined
  return parsed?.protocol === 'http:' || parsed?.protocol === 'https:' ? parsed.origin : undefined
}

/** The bot hosts central routes to, and the secret central proves itself to them with. */
const membership = Effect.gen(function* () {
  const { listed, secret } = yield* Config.all({
    listed: Config.string('BOT_HOSTS').pipe(Config.map(csv)),
    secret: Config.redacted('BOT_HOST_SECRET'),
  })
  const hosts = listed.map(origin).filter((host) => host !== undefined)
  if (hosts.length === 0 || hosts.length !== listed.length) {
    return yield* Effect.fail(
      new ConfigurationError({
        variable: 'BOT_HOSTS',
        message:
          'BOT_HOSTS must list every bot host\'s base URL, comma-separated, for example "http://bot-host-0.bot-host:3001,http://bot-host-1.bot-host:3001".',
      }),
    )
  }
  if (Redacted.value(secret).length < BOT_HOST_SECRET_MIN_LENGTH) {
    return yield* Effect.fail(
      new ConfigurationError({
        variable: 'BOT_HOST_SECRET',
        message: `Expected at least ${BOT_HOST_SECRET_MIN_LENGTH} characters. Generate one with: openssl rand -base64 32`,
      }),
    )
  }
  return { hosts, secret: Redacted.value(secret) }
})

interface Handler {
  readonly fetch: (request: Request) => Promise<Response>
  /** Takes over WebSocket upgrades: the voice socket. */
  readonly upgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void
  /** Runs at shutdown before the server closes, such as taking bots offline. */
  readonly close?: () => Promise<void>
}

/** Serve `handler` over HTTP until the program stops. */
const serve = (handler: Handler, host: string, port: number, name: string) =>
  Effect.gen(function* () {
    /** Upgraded sockets, which would hold the server open at shutdown. */
    const upgraded = new Set<Duplex>()
    const server = yield* Effect.acquireRelease(
      Effect.tryPromise(
        () =>
          new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
            const server = createServer(
              // Only WebSocket upgrades go to the voice socket. Others, such as h2c, stay requests.
              {
                shouldUpgradeCallback: (request) =>
                  handler.upgrade !== undefined &&
                  request.headers.upgrade?.toLowerCase() === 'websocket',
              },
              nodeListener(handler),
            )
            server.on('upgrade', (request, socket, head) => {
              upgraded.add(socket)
              socket.once('close', () => upgraded.delete(socket))
              handler.upgrade?.(request, socket, head)
            })
            server.once('error', reject)
            server.listen(port, host, () => resolve(server))
          }),
      ),
      (server) =>
        Effect.promise(async () => {
          // Bots going offline close their voice sockets with 1001; whatever is left, such as a
          // central's relayed socket, is cut, even when going offline failed.
          try {
            await handler.close?.()
          } finally {
            for (const socket of upgraded) socket.destroy()
            await new Promise<void>((resolve, reject) => {
              server.close((error) => (error === undefined ? resolve() : reject(error)))
            })
          }
        }),
    )
    const address = server.address()
    const bound = typeof address === 'object' && address !== null ? address.port : port
    yield* Effect.log(`${name} listening on http://${host}:${bound}/mcp`)
    return yield* Effect.never
  })

const main = Effect.gen(function* () {
  const config = yield* Config.all({
    transport: Config.string('MCP_TRANSPORT').pipe(Config.withDefault('http')),
    host: Config.string('MCP_HTTP_HOST').pipe(Config.withDefault('127.0.0.1')),
    port: Config.int('MCP_HTTP_PORT').pipe(Config.withDefault(3000)),
    publicBaseUrl: Config.string('PUBLIC_BASE_URL').pipe(Config.withDefault('')),
    allowedHosts: Config.string('ALLOWED_HOSTS').pipe(Config.withDefault('')),
    allowedOrigins: Config.string('ALLOWED_ORIGINS').pipe(Config.withDefault('')),
    timeoutMs: Config.int('DISCORD_MCP_REST_TIMEOUT_MS').pipe(Config.withDefault(15_000)),
  })
  const rest = { timeoutMs: config.timeoutMs, retries: 0, maxRateLimitWaitMs: 0 }

  if (config.transport === 'stdio') {
    // Stdio has one local caller. Its token is supplied by that caller's process environment, and
    // its scripts run on that caller's own machine.
    const token = yield* Config.redacted('DISCORD_TOKEN')
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() =>
        relayRuntime(
          DiscordRest.layer({ ...rest, token }).pipe(Layer.provide(RateGuard.layer())),
          makeIsolateHost(),
        ),
      ),
      (runtime) => Effect.promise(() => runtime.dispose()),
    )
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        serveStdio(() => buildRelayServer(runtime, { scripts: true, workflows: false })),
      ),
      (handle) => Effect.promise(() => handle.close()),
    )
    yield* Effect.log('Textile ready on stdio')
    return yield* Effect.never
  }

  if (config.transport !== 'http') {
    return yield* Effect.fail(
      new ConfigurationError({
        variable: 'MCP_TRANSPORT',
        message: 'MCP_TRANSPORT must be "http" or "stdio".',
      }),
    )
  }

  const tier = yield* Config.string('DISCORD_MCP_TIER').pipe(Config.withDefault('all'))
  if (tier !== 'all' && tier !== 'central' && tier !== 'bot-host') {
    return yield* Effect.fail(
      new ConfigurationError({
        variable: 'DISCORD_MCP_TIER',
        message: 'DISCORD_MCP_TIER must be "all", "central", or "bot-host".',
      }),
    )
  }
  const allowlist = yield* allowedUsers
  // Running agent code is a platform feature, which an unrestricted relay never offers.
  const scripts = allowlist !== undefined
  const listen = (handler: Handler) =>
    serve(handler, config.host, config.port, tier === 'all' ? 'textile' : `textile ${tier}`)
  /** Voice sockets for this process's bots, which bot hosting serves. */
  const voiceFor = (
    hosting:
      | (Pick<VoiceUpgradeOptions, 'grantStands' | 'manages' | 'allows'> & {
          readonly bots: BotRuntimes
          readonly limiters: BotLimiters
        })
      | undefined,
  ) =>
    hosting &&
    createVoiceUpgrade({
      bots: hosting.bots,
      checkToken: createTokenCheck({ rest, limiters: hosting.limiters }),
      grantStands: hosting.grantStands,
      manages: hosting.manages,
      allows: hosting.allows,
    })
  const closing = (hosting: { readonly bots: BotRuntimes } | undefined) =>
    hosting === undefined ? {} : { close: () => hosting.bots.close() }

  if (tier === 'bot-host') {
    const members = yield* membership
    const self = yield* Config.string('BOT_HOST_URL').pipe(Config.map(origin))
    if (self === undefined || !members.hosts.includes(self)) {
      return yield* Effect.fail(
        new ConfigurationError({
          variable: 'BOT_HOST_URL',
          message: "BOT_HOST_URL must be this bot host's base URL, exactly as BOT_HOSTS lists it.",
        }),
      )
    }
    const context = yield* Effect.context<never>()
    const log = (message: string) => Effect.runForkWith(context)(Effect.log(message))
    // Every bot host shares the database and runs its share of every online bot's shards.
    const hosting = yield* startBotHosting(allowlist, rest, {
      self,
      hostCount: members.hosts.length,
      owns: (botId) => ownerOf(members.hosts, botId) === self,
      route: (local) => routeDispatches({ ...members, self }, local, log),
      fenced: true,
      handoff: createHandoff(members.secret),
    })
    return yield* listen({
      ...createBotHost({ ...members, self }, createExecutor({ rest, scripts, ...hosting }), {
        ...hosting,
        upgrade: voiceFor(hosting),
        route: hosting?.workflows?.serve,
      }),
      ...closing(hosting),
    })
  }

  yield* checkPublicExposure({
    bindHost: config.host,
    publicBaseUrl: config.publicBaseUrl || undefined,
    allowedHosts: csv(config.allowedHosts),
    trustProxyIdentity: false,
    trustedProxyCidrs: [],
  })
  const oauth = yield* Config.all({
    clientId: Config.string('DISCORD_OAUTH_CLIENT_ID'),
    clientSecret: Config.redacted('DISCORD_OAUTH_CLIENT_SECRET'),
    encryptionKey: Config.redacted('OAUTH_ENCRYPTION_KEY'),
  })
  const community = yield* communityConfig
  const context = yield* Effect.context<never>()
  // Central holds no bot tokens: it records agent calls in storage, which bot hosts follow, and
  // forwards requests, voice sockets, and workflow routes to the bot host that owns each bot. It
  // records only where bot hosts host bots, which takes an allowlist naming users.
  const members = tier === 'central' ? yield* membership : undefined
  const centralStorageUrl = members === undefined ? '' : yield* storageUrl
  const record =
    members === undefined || centralStorageUrl === '' || !allowlist?.length
      ? undefined
      : recordAgentCalls(yield* connectStorageWorker(centralStorageUrl), members, (message) =>
          Effect.runForkWith(context)(Effect.logWarning(message)),
        )
  // Replicas of one process, such as during a rolling update, share shards like bot hosts, and
  // each serves every bot's REST traffic.
  const hosting =
    members === undefined
      ? yield* startBotHosting(allowlist, rest, {
          self: hostname(),
          hostCount: 1,
          owns: () => true,
          route: ({ workflows }) => workflows.dispatch,
          fenced: false,
        })
      : undefined
  const execute =
    members === undefined
      ? createExecutor({ rest, scripts, ...hosting })
      : forwardToBotHosts(members, record)
  const owners =
    members === undefined
      ? // Its callers are agents themselves, so a grant their headers name is not central's word.
        {
          upgrade: voiceFor(hosting && { bots: hosting.bots, limiters: hosting.limiters }),
          route: hosting?.workflows?.serve,
        }
      : { upgrade: forwardVoiceToBotHosts(members), route: forwardRoutesToBotHosts(members) }
  const relay = createRelay(
    {
      allowedHosts: csv(config.allowedHosts),
      allowedOrigins: [
        ...csv(config.allowedOrigins),
        ...(config.publicBaseUrl === '' ? [] : [new URL(config.publicBaseUrl).origin]),
      ],
      login: {
        ...oauth,
        ...(allowlist === undefined ? {} : { allowedUserIds: allowlist }),
        ...(community === undefined ? {} : { community }),
        log: (message) => Effect.runForkWith(context)(Effect.logWarning(message)),
        publicBaseUrl: config.publicBaseUrl || `http://127.0.0.1:${config.port}`,
      },
    },
    execute,
    fetch,
    owners,
  )
  return yield* listen({ ...relay, ...closing(hosting) })
})

const program = Layer.launch(Layer.effectDiscard(main)).pipe(
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause),
  ),
  Effect.provide(StderrLogging),
)

NodeRuntime.runMain(program, { disableErrorReporting: true })
