/**
 * The dispatch Worker: it runs each workflow revision as a user Worker in the dispatch namespace,
 * uploading it first if the namespace lacks it, and records the run in storage. It serves inbound
 * workflow routes, `/workflows/<bot ID>/<name>`. See apps/docs/research/workers-for-platforms.md.
 */
import {
  answer,
  clippedError,
  failure,
  handleRoute,
  ROUTE_DEADLINE_MS,
  ROUTE_REQUESTS_PER_BOT,
  ROUTE_TIMEOUT_MS,
  type RouteRequest,
  RUNS_KEPT,
  refuseRoute,
  reportedOutcome,
  type ScriptGrants,
  type ScriptOutcome,
  type ServeRoute,
  storable,
  storedLogs,
} from '@textile/isolate/cloud'
import {
  connectStorage,
  type EnabledRevision,
  type Storage,
  type WorkflowRunOutcome,
} from '@textile/storage'
import { type DeployEnv, deploy, scriptName } from './deploy.ts'

/** The broker's `Bot` object, as the dispatch Worker uses it (apps/broker). */
interface BotBroker {
  admit(limit: number, ttlMs: number): string | undefined
  release(lease: string): void
  user(botId: string): unknown
  redact(
    botId: string,
    runId: string,
    names: ReadonlyArray<string>,
    texts: ReadonlyArray<string>,
  ): ReadonlyArray<string>
}

/** What a run may do, which the broker reads as its outbound parameter `run`. */
interface Run {
  readonly runId: string
  readonly botId: string
  readonly workflowId: string
  readonly grants: ScriptGrants
  readonly secrets: ReadonlyArray<string>
}

export interface Env extends DeployEnv {
  /** The dispatch namespace, with the broker as its outbound Worker. */
  readonly DISPATCHER: DispatchNamespace
  readonly BOT: DurableObjectNamespace<BotBroker>
  readonly STORAGE: Fetcher
  readonly STORAGE_SECRET: string
}

/** Where the Bot objects live, as the broker places them. */
const LOCATION = 'enam'
/** The most a run's result may take, as on bot hosts. */
const RESULT_LIMIT_CHARS = 1024 * 1024
const NOT_FOUND = 'Worker not found'

/** Operator-facing. Never receives a token. */
// biome-ignore lint/suspicious/noConsole: a Worker logs to the console, which Workers Logs collects.
const log = (message: string) => console.warn(message)

/** One storage connection per isolate; a failed one is forgotten, so the next request retries. */
let connected: Promise<Storage> | undefined
const storageOf = (env: Env) => {
  if (connected !== undefined) return connected
  const connecting = connectStorage({
    url: 'https://storage.internal/',
    secret: env.STORAGE_SECRET,
    fetch: (request) => env.STORAGE.fetch(request),
  })
  connected = connecting
  connecting.catch(() => {
    if (connected === connecting) connected = undefined
  })
  return connecting
}

/** Upload `revision`'s user Worker from its stored bundle. */
const deployFromStorage = async (env: Env, storage: Storage, revision: EnabledRevision) => {
  const stored = await storage.loadWorkflowRevision(
    revision.botId,
    revision.name,
    revision.revision,
  )
  // A workflow deleted and published again reuses revision numbers, but not its ID.
  if (stored?.workflowId !== revision.workflowId) throw new Error('The revision no longer exists.')
  if (stored.bundle === null) throw new Error('The revision was stored before bundles were.')
  await deploy(env, revision, stored.bundle)
}

/** `promise`, or a rejection with `signal`'s reason once it aborts first. */
const until = <A>(promise: Promise<A>, signal: AbortSignal) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  ])

/**
 * Run `revision`'s user Worker once on `input`, as `entry.js` reads it, deploying it first when
 * the namespace lacks it. `runId` names the run to the broker. Rejects only when `signal`, the
 * caller's, aborts.
 */
const run = async (
  env: Env,
  storage: Storage,
  revision: EnabledRevision,
  runId: string,
  input: Record<string, unknown>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ScriptOutcome> => {
  const deadline = AbortSignal.timeout(timeoutMs)
  const stopped = AbortSignal.any([signal, deadline])
  const outbound: { run: Run } = {
    run: {
      runId,
      botId: revision.botId,
      workflowId: revision.workflowId,
      grants: revision.grants,
      secrets: revision.secrets,
    },
  }
  const invoke = async () => {
    const worker = await env.DISPATCHER.get(
      scriptName(revision),
      {},
      { outbound, limits: { cpuMs: timeoutMs } },
    )
    // The deadline stops the wait, not the run: it ends with this request, within its CPU limit.
    const response = await until(
      worker.fetch(
        new Request('https://run.internal/', { method: 'POST', body: JSON.stringify(input) }),
      ),
      stopped,
    )
    return until(response.text(), stopped)
  }
  let text: string
  try {
    text = await invoke().catch(async (error: unknown) => {
      if (!String(error).includes(NOT_FOUND)) throw error
      await deployFromStorage(env, storage, revision)
      return invoke()
    })
  } catch (error) {
    if (signal.aborted) throw error
    if (deadline.aborted) return { outcome: 'timed_out', timeoutMs }
    return { outcome: 'crashed', message: `The run failed: ${String(error)}` }
  }
  if (text.length > RESULT_LIMIT_CHARS) {
    return {
      outcome: 'crashed',
      message: `The script's result exceeded ${RESULT_LIMIT_CHARS} bytes.`,
    }
  }
  try {
    return reportedOutcome(JSON.parse(text))
  } catch {
    return {
      outcome: 'crashed',
      // Whole: the record redacts it before cutting it to size.
      message: `The script ended without a result: ${text}`,
    }
  }
}

/** What a record withheld its error and logs for: its secrets couldn't be read to redact them. */
const WITHHELD = "[withheld: the workflow's secrets could not be read to redact this run]"

/**
 * Run `runId`'s whole error and logs without the secret values it read or its revision's declared
 * secrets now hold, which only the bot's `Bot` object can open. Withheld when they can't be read.
 * Nothing is cut before this, so no part of a value can slip past it.
 */
const redacted = async (
  bot: DurableObjectStub<BotBroker>,
  revision: EnabledRevision,
  runId: string,
  error: string | null,
  logs: ReadonlyArray<string>,
) => {
  if (revision.secrets.length === 0) return { error, logs }
  try {
    const [clean = '', ...lines] = await bot.redact(revision.botId, runId, revision.secrets, [
      error ?? '',
      ...logs,
    ])
    return { error: error === null ? null : clean, logs: lines }
  } catch {
    return { error: WITHHELD, logs: [] }
  }
}

/**
 * Records run `runId` of `revision`, in the background, so a caller who hangs up doesn't lose it,
 * and tells the operator why one failed. `event` names its trigger and `receivedAt` its arrival.
 * Its error and logs are redacted whole, then cut to what a record keeps.
 */
const recorder =
  (
    ctx: ExecutionContext,
    storage: Storage,
    bot: DurableObjectStub<BotBroker>,
    revision: EnabledRevision,
    {
      runId,
      event,
      label,
      receivedAt,
    }: {
      readonly runId: string
      readonly event: string
      readonly label: string
      readonly receivedAt: Date
    },
  ) =>
  (outcome: WorkflowRunOutcome, error: string | null, logs: ReadonlyArray<string>) =>
    ctx.waitUntil(
      (async () => {
        const clean = await redacted(bot, revision, runId, error, logs)
        const clipped = clean.error === null ? null : clippedError(clean.error)
        if (clipped !== null) log(`${label} failed on ${event}: ${clipped}`)
        await storage.recordWorkflowRun(
          {
            workflowId: revision.workflowId,
            revision: revision.revision,
            event,
            outcome,
            error: clipped === null ? null : storable(clipped),
            logs: storedLogs(clean.logs.map(storable)),
            receivedAt,
            finishedAt: new Date(),
          },
          RUNS_KEPT,
        )
      })().catch((cause: unknown) => log(`${label}: its run was not recorded: ${String(cause)}`)),
    )

/**
 * Serve one route request with the bot's enabled revision of workflow `name`, within the bot's
 * route slots, which its `Bot` object counts across every location.
 */
const serveRoute =
  (env: Env, ctx: ExecutionContext): ServeRoute =>
  async (botId, name, request: RouteRequest, signal) => {
    const receivedAt = new Date()
    const storage = await storageOf(env)
    const revision = (await storage.enabledRevisions(botId)).find(
      (enabled) => enabled.name === name && enabled.route,
    )
    if (revision === undefined) return refuseRoute(404, 'not_found')
    const bot = env.BOT.get(env.BOT.idFromName(botId), { locationHint: LOCATION })
    // The slot lasts no longer than the request may, even if its release never arrives.
    const lease = await bot.admit(ROUTE_REQUESTS_PER_BOT, ROUTE_DEADLINE_MS)
    if (lease === undefined) return refuseRoute(503, 'unavailable', { 'retry-after': '1' })
    try {
      const event = `HTTP ${request.method}`
      const label = `Workflow ${name} (revision ${revision.revision}) of bot ${botId}`
      const runId = crypto.randomUUID()
      const record = recorder(ctx, storage, bot, revision, { runId, event, label, receivedAt })
      const user = await bot.user(botId).catch((cause: unknown) => {
        log(`${label}: the bot's user could not be read: ${String(cause)}`)
        return undefined
      })
      if (user === undefined) return refuseRoute(503, 'unavailable', { 'retry-after': '1' })
      const outcome = await run(
        env,
        storage,
        revision,
        runId,
        { user, request },
        ROUTE_TIMEOUT_MS,
        signal,
      )
      if (outcome.outcome !== 'completed') {
        record(outcome.outcome, failure(outcome), 'logs' in outcome ? outcome.logs : [])
        return outcome.outcome === 'timed_out'
          ? refuseRoute(504, 'workflow_timed_out')
          : refuseRoute(502, 'workflow_failed')
      }
      const response = answer(outcome.result)
      if (response !== undefined) {
        record('completed', null, outcome.logs)
        return response
      }
      record('crashed', 'The fetch handler answered with a malformed response.', outcome.logs)
      return refuseRoute(502, 'workflow_failed')
    } finally {
      // Kept alive past the response, so a caller hanging up doesn't cancel it.
      ctx.waitUntil(bot.release(lease))
    }
  }

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> =>
    handleRoute(request, new URL(request.url).origin, serveRoute(env, ctx)),
}
