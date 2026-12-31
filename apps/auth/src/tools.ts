/**
 * The MCP tools central runs itself, on Cloudflare, as `TOOLS_ON_WORKER` says:
 *
 * - `api`: the Discord API tools, whose calls go to the bot's `Bot` object in the broker, which
 *   holds the bot's one rate limiter. Every other MCP message goes to the bot host that owns the bot.
 * - `all`: every message but a voice tool's call, which goes to the bot host holding the bot's
 *   voice. Scripts and workflows compile on the bundling Worker and run on the dispatch Worker, and
 *   the broker seals workflow secrets.
 *
 * Loaded only then, so the auth server alone never evaluates it.
 * apps/docs/research/central-on-workers.md has the design.
 */

import validators from 'textile:body-validators'
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { VOICE_TOOL_NAMES, voiceTools } from '@textile/bot-host/voice-tools'
import {
  type AnyToolDef,
  authorizeWithPrincipal,
  type Principal,
  registerResources,
  registerTools,
  ValidationError,
} from '@textile/core'
import { BodyValidators, DiscordRest, relayTools } from '@textile/discord-api/relay'
import { remoteDiscordRest, restErrorOf } from '@textile/discord-api/remote'
import {
  buildingBotsGuideResource,
  type DispatchConnection,
  defineScriptRun,
  makeWorkflowManager,
  relayInstructions,
  remoteDispatch,
  storedKv,
  Workflows,
  workflowTools,
} from '@textile/isolate/cloud'
import type { Storage } from '@textile/storage'
import {
  type BundlerConnection,
  remoteBundler,
  remoteScriptTools,
  ScriptBuildError,
} from '@textile/workflow-bundle'
import { Effect, Layer, ManagedRuntime } from 'effect'
import guide from '../../docs/content/building-bots.md'
import { type AgentBroker, botOf } from './broker.ts'
import { type Admitted, IDLE_TIMEOUT_MS, type LocalTools, toolCalled } from './central.ts'
import type { DashboardChange, DashboardWorkflows } from './dashboard.ts'
import { tokenMark } from './hosts.ts'

/** What scripts and workflows reach from here, with `TOOLS_ON_WORKER` set to `all`. */
export interface AgentCode {
  readonly storage: () => Promise<Storage>
  readonly bundler: BundlerConnection
  readonly dispatch: DispatchConnection
  /** The dispatch Worker's hostname for Discord Activities, if it serves them. */
  readonly activityHost?: string | undefined
  readonly log: (message: string) => void
}

/** How long a publish's probe may load a revision, as on a bot host. */
const PROBE_TIMEOUT_MS = 10_000
/** What a publish probe may call: nothing. */
const NO_GRANTS = { operations: [], families: [], hosts: [] }
/** A wait nobody cancels: a publish waits for its probe, which has a deadline of its own. */
const NEVER = new AbortController().signal
/** Why a bot can't be let go offline. */
const HELD_BY_WORKFLOWS = 'Enabled workflows keep it online. Disable them first.'
/**
 * How long past its own timeout a script or probe may hold its bot's turn, should its request
 * vanish without ending it: room for the upload to the dispatch Worker.
 */
const TURN_GRACE_MS = 60_000

/**
 * Run `work` in the bot's turn in `queue`: one at a time per bot, as a bot host's run queues
 * order scripts and publish probes. The turn ends with `work`, or `timeoutMs` and some grace later.
 */
const inTurn = async <A>(
  bots: DurableObjectNamespace<AgentBroker>,
  botId: string,
  queue: 'script' | 'publish',
  timeoutMs: number,
  work: () => Promise<A>,
) => {
  const turn = await botOf(bots, botId).turn(queue, timeoutMs + TURN_GRACE_MS)
  try {
    return await work()
  } finally {
    turn[Symbol.dispose]()
  }
}

const API_TOOL_NAMES: ReadonlySet<string> = new Set(relayTools.map((tool) => tool.name))

/** Who an agent's calls run as: the request's bot, with every scope the relay grants. */
const PRINCIPAL: Principal = {
  id: 'request-bot',
  kind: 'discord-bot',
  scopes: new Set(['mcp:read', 'mcp:write', 'mcp:destructive', 'bot:admin']),
}

/** Built once per isolate: the catalog, and request body validators compiled at build time. */
const shared = Layer.mergeAll(
  Layer.succeed(OperationCatalog)(
    Effect.runSync(Effect.provide(OperationCatalog, OperationCatalog.layer)),
  ),
  Layer.succeed(BodyValidators)(validators),
)

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })

const invalidBot = () =>
  json(403, {
    error: 'invalid_bot_token',
    error_description: 'Supply a valid bot token in X-Discord-Bot-Token.',
  })

/**
 * Why Discord refused the agent's token, as a bot host answers it: a bad token is 403, a rate
 * limit 429 with when to retry, and anything else 502.
 */
const refusal = (encoded: unknown) => {
  const error = restErrorOf(encoded)
  if (error._tag === 'DiscordApiError' && error.httpStatus === 401) return invalidBot()
  if (error._tag === 'DiscordRateLimitError') {
    return json(
      429,
      { error: 'discord_rate_limited' },
      { 'retry-after': String(Math.ceil(error.retryAfterMs / 1000)) },
    )
  }
  return json(502, { error: 'discord_unavailable' })
}

/** The building-bots page, bundled from the docs. */
const guideResource = buildingBotsGuideResource(() => Effect.succeed(guide))

/**
 * `discord_script_run` here: compiled on the bundling Worker, then run once on the dispatch
 * Worker, in the bot's turn, whose broker acts as the token this request's agent sent, named by
 * its mark.
 */
const scriptRunOn = (code: AgentCode, bots: DurableObjectNamespace<AgentBroker>, mark: string) => {
  const compiler = remoteScriptTools(code.bundler)
  const dispatch = remoteDispatch(code.dispatch)
  return defineScriptRun(({ source, grants, timeoutMs }) =>
    Effect.gen(function* () {
      const script = yield* Effect.tryPromise({
        try: () => compiler.compileScript(source),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          error instanceof ScriptBuildError
            ? Effect.fail(new ValidationError({ message: error.message, issues: error.issues }))
            : Effect.die(error),
        ),
      )
      const rest = yield* DiscordRest
      const bot = (yield* rest.request({
        method: 'GET',
        route: '/users/@me',
        operationFamily: 'user',
      })) as { readonly id: string }
      const { outcome, denied } = yield* Effect.promise((signal) =>
        inTurn(bots, bot.id, 'script', timeoutMs, () =>
          dispatch.script(
            {
              kind: 'script',
              botId: bot.id,
              user: bot,
              script,
              grants,
              timeoutMs,
              tokenMark: mark,
            },
            signal,
          ),
        ),
      )
      return { ...outcome, denied }
    }),
  )
}

/** A bot's workflows, managed here as a bot host manages them. */
export const workflowsOn = async (code: AgentCode, bots: DurableObjectNamespace<AgentBroker>) => {
  const storage = await code.storage()
  const dispatch = remoteDispatch(code.dispatch)
  return makeWorkflowManager({
    storage,
    bundler: remoteBundler(code.bundler),
    probe: async (caller, bundle) =>
      (
        await inTurn(bots, caller.botId, 'publish', PROBE_TIMEOUT_MS, () =>
          dispatch.script(
            {
              kind: 'probe',
              botId: caller.botId,
              user: caller.botUser,
              script: bundle,
              grants: NO_GRANTS,
              timeoutMs: PROBE_TIMEOUT_MS,
            },
            NEVER,
          ),
        )
      ).outcome,
    scanIds: remoteScriptTools(code.bundler).hardCodedIds,
    secrets: {
      // Sealed by the broker, which holds the secret key; nothing here does.
      set: (botId, name, value) => botOf(bots, botId).setSecret(botId, name, value),
      delete: (botId, name) => storage.deleteSecret(botId, name),
      list: (botId) => storage.listSecrets(botId),
    },
    dispatch,
    activityHost: code.activityHost,
    now: Date.now,
    log: code.log,
    // Storage already holds the bot by its enabled workflows and tells bot hosts. Released, it
    // stays online for its idle time, as when a bot host releases it.
    changed: async (botId) => {
      if ((await storage.enabledRevisions(botId)).length > 0) return
      await storage.keepBotOnline(botId, Date.now() + IDLE_TIMEOUT_MS)
    },
  })
}

/**
 * A bot's workflows as the dashboard reaches them: the manager the tools use, and its changes made
 * by a person rather than an agent. Enabling reads the bot's application from its broker, as its
 * stored token reads it, since a person brings no token. A refusal is told as the tools tell it;
 * anything else throws.
 */
export const dashboardWorkflowsOn = async (
  code: AgentCode,
  bots: DurableObjectNamespace<AgentBroker>,
): Promise<DashboardWorkflows> => {
  const [manager, storage] = await Promise.all([workflowsOn(code, bots), code.storage()])
  /** The workflow's KV store, within the limits its runs have, or undefined when it's gone. */
  const kvOf = async (botId: string, workflow: string) => {
    const id = await storage.workflowIdOf(botId, workflow)
    return id === undefined ? undefined : storedKv(storage, id)
  }
  const gone = (workflow: string) => `No workflow is named ${workflow}.`
  /** Make `change`; a refusal is returned, as the KV store and schedules refuse, or thrown. */
  const make = async (botId: string, actorId: string, change: DashboardChange) => {
    // The bot's user only feeds a publish's probe, which the dashboard never runs, so changes
    // never ask Discord for it, and work while Discord refuses the bot's token.
    const caller = { botId, botUser: null, actorId, via: 'dashboard' as const }
    /** Record a change to `workflow`'s data unless it was refused, and pass the refusal on. */
    const recorded = async (
      refused: string | undefined,
      workflow: string,
      action: 'set-value' | 'delete-value' | 'cancel-schedule',
      subject: string,
    ) => {
      if (refused !== undefined) return refused
      await storage.recordChange(botId, {
        workflowName: workflow,
        action,
        subject,
        actorId,
        via: 'dashboard',
      })
      return undefined
    }
    switch (change.kind) {
      case 'enable': {
        // Enabling checks the application's flags for privileged intents, as Discord has them now.
        const application = (await botOf(bots, botId).application(botId)) as {
          readonly flags?: number
        }
        await manager.enable(caller, change.workflow, change.revision, application.flags ?? 0)
        return undefined
      }
      case 'disable':
        return manager.disable(caller, change.workflow)
      case 'delete':
        return manager.delete(caller, change.workflow)
      case 'set-value': {
        let parsed: unknown
        try {
          parsed = JSON.parse(change.value)
        } catch {
          return 'A stored value is JSON: a string needs quotes, as in "hello".'
        }
        // Stored compact, as a run's `kv.set` stores it, so the editor's indentation never counts
        // against the workflow's limit. A number past what JSON keeps, such as 1e309, would come
        // back as null, so it's refused instead.
        let lost = false
        const compact = JSON.stringify(parsed, (_, value: unknown) => {
          if (typeof value === 'number' && !Number.isFinite(value)) lost = true
          return value
        })
        if (lost) return 'A number in it is too large to keep.'
        const kv = await kvOf(botId, change.workflow)
        if (kv === undefined) return gone(change.workflow)
        return recorded(await kv.set(change.key, compact), change.workflow, 'set-value', change.key)
      }
      case 'delete-value': {
        const id = await storage.workflowIdOf(botId, change.workflow)
        if (id === undefined) return gone(change.workflow)
        // A key already gone, as when a run deleted it, is deleted all the same, and logs nothing.
        if (!(await storage.deleteWorkflowValue(id, change.key))) return undefined
        return recorded(undefined, change.workflow, 'delete-value', change.key)
      }
      case 'cancel-schedule': {
        const id = await storage.workflowIdOf(botId, change.workflow)
        if (id === undefined) return gone(change.workflow)
        const handler = await storage.takeSchedule(id, change.id)
        return handler === undefined
          ? 'That schedule already fired or was cancelled.'
          : recorded(undefined, change.workflow, 'cancel-schedule', handler)
      }
      case 'set-secret':
        return manager.setSecret(caller, change.secret, change.value)
      case 'delete-secret':
        return manager.deleteSecret(caller, change.secret)
      case 'keep-online':
        await storage.holdBot(botId, caller)
        return undefined
      case 'go-offline': {
        if (await storage.releaseBot(botId, caller)) {
          // At once, whatever idle time an agent's last call left it.
          await storage.setBotOffline(botId, { idleAt: Number.MAX_SAFE_INTEGER })
          return undefined
        }
        return (await storage.enabledRevisions(botId)).length > 0 ? HELD_BY_WORKFLOWS : undefined
      }
    }
  }
  /** A refusal as the tools tell it; its issues say what still runs and what to do next. */
  const told = (error: unknown) => {
    if (error instanceof ValidationError) return [error.message, ...error.issues].join(' ')
    throw error
  }
  return {
    manager,
    change: async (botId, actorId, change) => {
      try {
        return (await make(botId, actorId, change)) ?? undefined
      } catch (error) {
        return told(error)
      }
    },
    query: async (botId, actorId, query) => {
      try {
        const caller = { botId, botUser: null, actorId, via: 'dashboard' as const }
        return { answer: await manager.queryDatabase(caller, query) }
      } catch (error) {
        return { refused: told(error) }
      }
    },
  }
}

/** Whose agent is connecting, as JSON, which only the bot's `Bot` object reads (apps/broker). */
const CONNECTED_HEADER = 'x-textile-connected'

/** Why Discord refuses the bot token a request brought, or undefined once it's checked. */
const checked = async (
  bots: DurableObjectNamespace<AgentBroker>,
  { botId, token, verified: accepted }: Admitted,
) => {
  const verified = await botOf(bots, botId)
    .verifyAgent(botId, token)
    .catch(() => undefined)
  if (verified === undefined) {
    return json(503, { error: 'broker_unavailable' }, { 'retry-after': '1' })
  }
  if (!verified.ok) return refusal(verified.error)
  accepted?.()
  return undefined
}

/**
 * The tools central runs itself, through `bots`, and with `code`, scripts and workflows too.
 * Each request runs as the bot its token names, as on a bot host: Discord checks the token first.
 */
export const localTools = (
  bots: DurableObjectNamespace<AgentBroker>,
  code?: AgentCode,
): LocalTools => ({
  serves: (body) => {
    if (code === undefined) {
      const called = body === undefined ? undefined : toolCalled(body)
      return called !== undefined && API_TOOL_NAMES.has(called)
    }
    const called = body === undefined ? undefined : toolCalled(body)
    return called === undefined || !VOICE_TOOL_NAMES.has(called)
  },

  connect: async (request, name, admitted) => {
    const { botId, actorId, grantId } = admitted
    const refused = await checked(bots, admitted)
    if (refused !== undefined) return refused
    if (actorId === undefined) return json(403, { error: 'no_discord_user' })
    // After the checks, so a plain request tells the agent script why it can't connect.
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return json(426, { error: 'upgrade_required' }, { upgrade: 'websocket' })
    }
    return botOf(bots, botId).fetch(`https://bot.internal/agents/${name}`, {
      headers: {
        upgrade: 'websocket',
        [CONNECTED_HEADER]: JSON.stringify({ userId: actorId, grantId }),
      },
    })
  },

  run: async (request, admitted) => {
    const { botId, token, actorId, grantId } = admitted
    const refused = await checked(bots, admitted)
    if (refused !== undefined) return refused
    const bot = botOf(bots, botId)
    const workflows =
      code === undefined || actorId === undefined ? undefined : await workflowsOn(code, bots)
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        shared,
        Layer.succeed(DiscordRest)(remoteDiscordRest((call) => bot.agent(botId, token, call))),
        workflows === undefined || actorId === undefined
          ? Layer.empty
          : Layer.succeed(Workflows)({ host: workflows, actorId, grantId }),
      ),
    )
    const tools: ReadonlyArray<AnyToolDef> =
      code === undefined
        ? relayTools
        : [
            ...relayTools,
            scriptRunOn(code, bots, await tokenMark(token)),
            ...(workflows === undefined ? [] : workflowTools),
            // Listed here; their calls go to the bot host holding the bot's voice.
            ...voiceTools(() => undefined),
          ]
    const mcp = createMcpHandler(
      () => {
        const server = new McpServer(
          { name: 'textile', version: '0.1.0' },
          { instructions: relayInstructions(workflows !== undefined) },
        )
        registerTools({
          server,
          tools,
          selection: { toolsets: new Set(['operator', 'api']), enabledGates: new Set(['always']) },
          runtime,
          authorize: authorizeWithPrincipal(() => Effect.succeed(PRINCIPAL)),
          authProfile: 'bot',
        })
        if (workflows !== undefined)
          registerResources({ server, resources: [guideResource], runtime })
        return server
      },
      { legacy: 'stateless', maxSubscriptions: 0 },
    )
    try {
      const response = await mcp.fetch(request)
      // Complete the bounded response before releasing the runtime, as a bot host does.
      const body = await response.arrayBuffer()
      const headers = new Headers(response.headers)
      headers.set('cache-control', 'no-store')
      return new Response(body.byteLength === 0 ? null : body, {
        status: response.status,
        headers,
      })
    } catch {
      return json(502, { error: 'request_failed' })
    } finally {
      await mcp.close()
      await runtime.dispose()
    }
  },
})
