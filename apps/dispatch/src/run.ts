/**
 * Running one workflow revision as a user Worker in the dispatch namespace, uploading it first if
 * the namespace lacks it, and recording the run in storage, redacted. Routes, Gateway events, and
 * schedule ticks all run through here.
 */
import {
  clippedError,
  type Denial,
  type DeployedRevision,
  type ForwardedInteraction,
  failure,
  RUNS_KEPT,
  redactor,
  reportedOutcome,
  type ScriptGrants,
  type ScriptOutcome,
  storable,
  storedLogs,
} from '@textile/isolate/cloud'
import {
  connectStorage,
  type EnabledRevision,
  type RevisionTerms,
  type Storage,
  type WorkflowRunOutcome,
} from '@textile/storage'
import { remoteBundler } from '@textile/workflow-bundle'
import { type DatabaseEnv, type DatabasePreviews, ensureDatabase } from './database.ts'
import { type DeployEnv, deploy, scriptName } from './deploy.ts'
import { type CheckedRevision, checkedTerms } from './terms.ts'

/** Who sent a public request: one network, or one zone's Workers (`callerOf` in throttle.ts). */
export interface Caller {
  readonly key: string
  /** Whether it is a zone's Workers, as Discord's proxy for Activities is, so many people at once. */
  readonly worker: boolean
}

/** The broker's `Bot` object, as the dispatch Worker uses it (apps/broker). */
export interface BotBroker extends DatabasePreviews {
  admit(limit: number, ttlMs: number): string | undefined
  release(lease: string): void
  user(botId: string): unknown
  /** Trade an Activity's sign-in code for an access token, with the bot's client secret. */
  signIn(
    botId: string,
    code: unknown,
    caller: Caller,
  ): {
    readonly status: number
    readonly body: Readonly<Record<string, unknown>>
    /** Seconds to wait, when Discord isn't to be asked now. */
    readonly retryAfter?: number
  }
  /**
   * Whom an Activity's access token belongs to: a user, nobody Discord accepts, or not known
   * until `retryAfter` seconds pass, while the bot's OAuth2 calls, or `caller`'s, are throttled.
   */
  activityUser(
    botId: string,
    token: string,
    caller: Caller,
  ): { readonly userId: string } | { readonly invalid: true } | { readonly retryAfter: number }
  redact(
    botId: string,
    runId: string,
    names: ReadonlyArray<string>,
    texts: ReadonlyArray<string>,
  ): ReadonlyArray<string>
  denials(botId: string, runId: string): ReadonlyArray<Denial>
  /** The terms in a revision's seal, or undefined when it isn't that revision's. */
  openTerms(
    botId: string,
    workflowId: string,
    revision: number,
    seal: string,
  ): RevisionTerms | undefined
  /**
   * What `workflow` reported of `run` on the computer of whoever develops it there, on `input` as
   * JSON, or undefined, having run nothing, while nobody does. Rejects when that computer goes away.
   */
  develop(workflow: string, run: Run, input: string): string | undefined
}

/** A run nobody waits on but its answer: it outlives the request that started it only there. */
export const UNCANCELLED: AbortSignal = new AbortController().signal

/** What a run may do, which the broker reads as its outbound parameter `run`. */
export interface Run {
  readonly runId: string
  readonly botId: string
  /** The workflow whose KV the run keeps; empty for a script or a probe, which have none. */
  readonly workflowId: string
  readonly grants: ScriptGrants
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
  /** The mark of the token a script's agent call verified, for the broker to act with. */
  readonly tokenMark?: string
  /**
   * When the run's time is up, in epoch milliseconds. Past it the broker refuses its calls, since
   * a user Worker can go on after its caller stopped waiting.
   */
  readonly deadline?: number
}

export interface Env extends DeployEnv, DatabaseEnv {
  /** The dispatch namespace, with the broker as its outbound Worker. */
  readonly DISPATCHER: DispatchNamespace
  readonly BOT: DurableObjectNamespace<BotBroker>
  readonly STORAGE: Fetcher
  readonly STORAGE_SECRET: string
  /** What bot hosts post runs with, as `Authorization: Bearer <secret>`. */
  readonly DISPATCH_SECRET: string
  /** `on` once this Worker's cron trigger, not bot hosts, fires workflows' schedules. */
  readonly FIRE_SCHEDULES: string
  /** The bundling Worker, which builds revisions stored before bundles were. */
  readonly BUNDLER?: Fetcher
  readonly BUNDLER_SECRET?: string
  /** Route requests one caller may send, and all callers together, in each Cloudflare location. */
  readonly ROUTES_PER_CALLER: RateLimit
  readonly ROUTES_IN_TOTAL: RateLimit
  /** Activity requests one zone's Workers may send, and everyone together, as above. */
  readonly ACTIVITIES_PER_WORKER: RateLimit
  readonly ACTIVITIES_IN_TOTAL: RateLimit
  /** The hostname that serves Discord Activities, and nothing else. Without it, none are served. */
  readonly ACTIVITY_HOST?: string
  /** `on` once every revision is sealed: one without a seal then neither runs nor uploads. */
  readonly SEALED_REVISIONS_ONLY: string
}

/** Where the Bot objects live, as the broker places them. */
const LOCATION = 'enam'
/** The most a run's result may take, as on bot hosts. */
const RESULT_LIMIT_CHARS = 1024 * 1024
const NOT_FOUND = 'Worker not found'

/** Whether `error` says the namespace has no user Worker of the name asked for. */
export const missingWorker = (error: unknown) => String(error).includes(NOT_FOUND)

/** Operator-facing. Never receives a token. */
// biome-ignore lint/suspicious/noConsole: a Worker logs to the console, which Workers Logs collects.
export const log = (message: string) => console.warn(message)

/** One storage connection per isolate; a failed one is forgotten, so the next request retries. */
let connected: Promise<Storage> | undefined
export const storageOf = (env: Env) => {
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

/** Bot `botId`'s broker object. */
export const botOf = (env: Env, botId: string) =>
  env.BOT.get(env.BOT.idFromName(botId), { locationHint: LOCATION })

/** Names a revision in operator logs. */
export const labelOf = ({ botId, name, revision }: EnabledRevision) =>
  `Workflow ${name} (revision ${revision}) of bot ${botId}`

/**
 * The bundle of a revision stored before revisions kept one, built from its source by the bundling
 * Worker, as bot hosts build it from source themselves. Those revisions took no npm packages.
 * Without the bundling Worker bound here, such a revision can't run, and its run says how to fix it.
 */
const bundleOf = async (env: Env, source: string) => {
  if (env.BUNDLER === undefined || env.BUNDLER_SECRET === undefined) {
    throw new Error(
      'This revision was published before Textile kept bundles, and the dispatch Worker has no bundling Worker to build it. Publish the workflow again.',
    )
  }
  const { BUNDLER } = env
  const bundle = remoteBundler({
    url: 'https://bundler.internal/',
    secret: env.BUNDLER_SECRET,
    fetch: (request) => BUNDLER.fetch(request),
  })
  return (await bundle({ source, dependencies: {} })).bundle
}

/**
 * Upload `revision`'s user Worker from its stored bundle, or one built from its source, bound to
 * its bot's database when it declares one, which is created first if the bot has none, and with
 * its Activity's files when it carries them.
 */
export const deployFromStorage = async (env: Env, storage: Storage, revision: DeployedRevision) => {
  const stored = await storage.loadWorkflowRevision(
    revision.botId,
    revision.name,
    revision.revision,
  )
  // A workflow deleted and published again reuses revision numbers, but not its ID.
  if (stored?.workflowId !== revision.workflowId) throw new Error('The revision no longer exists.')
  const files = stored.activity
    ? await storage.loadActivityFiles(stored.workflowId, stored.revision)
    : []
  const terms = await checkedTerms(env, stored, files)
  const [bundle, database] = await Promise.all([
    stored.bundle ?? bundleOf(env, stored.source),
    terms.database ? ensureDatabase(env, storage, revision.botId) : undefined,
  ])
  await deploy(env, revision, bundle, database, files)
}

/** The run couldn't start by its deadline, so it never ran: an interaction Discord stopped waiting for. */
export class TooLate extends Error {
  override name = 'TooLate'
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

export interface RunOptions {
  /** Names the run to the broker, which keeps the secret values it read under it. */
  readonly runId: string
  /** What the run is for, as `entry.js` reads it: the bot's `user`, and the trigger. */
  readonly input: Record<string, unknown>
  /** The interaction an event's run handles, whose token answers it. */
  readonly interaction?: ForwardedInteraction
  /** Whose message or interaction an event's run handles. */
  readonly personId?: string
  readonly timeoutMs: number
  /** The caller's. The run's own deadline is `timeoutMs`. */
  readonly signal: AbortSignal
  /**
   * The latest it may start, in epoch milliseconds, checked as it starts and again after an
   * upload, which can take seconds: an interaction's answer is no use to Discord past it.
   */
  readonly startBy?: number
}

/** How a run ended, and whether it was its developer's local code that ran. */
export type RunOutcome = ScriptOutcome & { readonly local?: boolean }

/**
 * Run `revision`'s user Worker once, deploying it first when the namespace lacks it. One that may
 * not run crashes with why, so its record says so. While someone develops the workflow, it runs on
 * their computer instead, and the outcome says so. Rejects when `signal` aborts, and with `TooLate`,
 * having run nothing, past `startBy`.
 */
export const run = async (
  env: Env,
  storage: Storage,
  revision: CheckedRevision,
  { runId, input, interaction, personId, timeoutMs, signal, startBy }: RunOptions,
): Promise<RunOutcome> => {
  if (revision.refused !== undefined) return { outcome: 'crashed', message: revision.refused }
  let local = false
  const outcome = await invoke(env, {
    name: scriptName(revision),
    outbound: {
      runId,
      botId: revision.botId,
      workflowId: revision.workflowId,
      grants: revision.grants,
      secrets: revision.secrets,
      ...(interaction === undefined ? {} : { interaction }),
      ...(personId === undefined ? {} : { personId }),
    },
    input,
    timeoutMs,
    signal,
    ...(startBy === undefined ? {} : { startBy }),
    redeploy: () => deployFromStorage(env, storage, revision),
    ...(revision.developed && {
      elsewhere: async (outbound, body) => {
        // Until it's known that nobody ran it there, so a run lost on its way back counts as local.
        local = true
        const answered = await botOf(env, revision.botId).develop(revision.name, outbound, body)
        local = answered !== undefined
        return answered
      },
    }),
  })
  return local ? { ...outcome, local } : outcome
}

export interface Invocation extends Pick<RunOptions, 'input' | 'timeoutMs' | 'signal' | 'startBy'> {
  /** The user Worker's name in the namespace. */
  readonly name: string
  /** What the broker reads as the run's outbound parameter `run`. */
  readonly outbound: Run
  /**
   * Uploads the user Worker when the namespace lacks it. Without it, the run waits briefly for an
   * upload that just happened to arrive, then crashes.
   */
  readonly redeploy?: () => Promise<void>
  /** Runs it somewhere else, answering as the user Worker would, or undefined to run it here. */
  readonly elsewhere?: (outbound: Run, body: string) => Promise<string | undefined>
}

/**
 * A user Worker just uploaded takes a moment to reach the namespace, which meanwhile answers that
 * it has none. How long to keep looking for it, and the longest wait between looks, short enough
 * that an interaction looks again well before its 2 s admission ends.
 */
const UPLOAD_ARRIVAL_PATIENCE_MS = 3000
const UPLOAD_ARRIVAL_MAX_WAIT_MS = 250
const UPLOAD_ARRIVAL_FIRST_WAIT_MS = 50

/**
 * `attempt`'s result, uploading the user Worker with `redeploy` when the namespace lacks it, and
 * waiting for an upload to arrive while it still does. Any other failure, and a Worker that never
 * arrives, reject. A missing Worker never started, so trying again runs nothing twice.
 */
const reachUploaded = async <A>(
  attempt: () => Promise<A>,
  redeploy: (() => Promise<void>) | undefined,
  stopped: AbortSignal,
): Promise<A> => {
  let uploaded = redeploy === undefined
  let giveUpAt = Date.now() + UPLOAD_ARRIVAL_PATIENCE_MS
  for (let ms = UPLOAD_ARRIVAL_FIRST_WAIT_MS; ; ) {
    try {
      return await attempt()
    } catch (error) {
      if (!missingWorker(error) || Date.now() >= giveUpAt) throw error
      if (!uploaded) {
        await redeploy?.()
        uploaded = true
        giveUpAt = Date.now() + UPLOAD_ARRIVAL_PATIENCE_MS
        continue
      }
      await until(new Promise((resolve) => setTimeout(resolve, ms)), stopped)
      ms = Math.min(ms * 2, UPLOAD_ARRIVAL_MAX_WAIT_MS)
    }
  }
}

/**
 * Run user Worker `name` once on `input`. Rejects when `signal` aborts, and with `TooLate`, having
 * run nothing, past `startBy`.
 */
export const invoke = async (
  env: Env,
  { name, outbound: params, input, timeoutMs, signal, startBy, redeploy, elsewhere }: Invocation,
): Promise<ScriptOutcome> => {
  const body = JSON.stringify(input)
  const deadline = AbortSignal.timeout(timeoutMs)
  const stopped = AbortSignal.any([signal, deadline])
  // The deadline below stops the wait; this one stops the run acting once the wait is over.
  const outbound: { run: Run } = { run: { ...params, deadline: Date.now() + timeoutMs } }
  const inTime = () => {
    if (startBy !== undefined && Date.now() > startBy) {
      throw new TooLate(`It could not start by its deadline, ${new Date(startBy).toISOString()}.`)
    }
  }
  const attempt = async () => {
    inTime()
    if (elsewhere !== undefined) {
      const answered = await until(elsewhere(outbound.run, body), stopped)
      if (answered !== undefined) return answered
      // Finding out that nobody answers there takes a moment.
      inTime()
    }
    const worker = await env.DISPATCHER.get(name, {}, { outbound, limits: { cpuMs: timeoutMs } })
    // A rebuild or upload can outlast the run's deadline, or the caller can hang up meanwhile.
    // Starting the user Worker then would run its side effects after the run was given up on.
    stopped.throwIfAborted()
    // The deadline stops the wait, not the run: it ends with this request, within its CPU limit.
    const response = await until(
      worker.fetch(new Request('https://run.internal/', { method: 'POST', body })),
      stopped,
    )
    return until(response.text(), stopped)
  }
  let text: string
  try {
    text = await reachUploaded(attempt, redeploy, stopped)
  } catch (error) {
    if (signal.aborted || error instanceof TooLate) throw error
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
 * Run `runId`'s whole error and logs without `hidden`, such as the interaction token it handled,
 * nor the secret values it read or its revision's declared secrets now hold, which only the bot's
 * `Bot` object can open. Withheld when those can't be read. Nothing is cut before this, so no part
 * of a value can slip past it.
 */
const redacted = async (
  bot: DurableObjectStub<BotBroker>,
  revision: CheckedRevision,
  { runId, hidden }: { readonly runId: string; readonly hidden: ReadonlyArray<string> },
  error: string | null,
  logs: ReadonlyArray<string>,
) => {
  const local = redactor(hidden)
  const texts = [local(error ?? ''), ...logs.map(local)]
  if (revision.secrets.length === 0) {
    const [clean = '', ...lines] = texts
    return { error: error === null ? null : clean, logs: lines }
  }
  try {
    const [clean = '', ...lines] = await bot.redact(revision.botId, runId, revision.secrets, texts)
    return { error: error === null ? null : clean, logs: lines }
  } catch {
    return { error: WITHHELD, logs: [] }
  }
}

export interface RecordOptions {
  readonly runId: string
  /** What the run was for: the Gateway event, `schedule <cron>`, or `HTTP <method>`. */
  readonly event: string
  readonly receivedAt: Date
  /** Values its error and logs never show, beyond the bot's secrets. */
  readonly hidden?: ReadonlyArray<string>
}

/**
 * Records run `runId` of `revision`, in the background, so a caller who hangs up doesn't lose it,
 * and tells the operator why one failed. Its error and logs are redacted whole, then cut to what
 * a record keeps.
 */
export const recorder =
  (
    ctx: ExecutionContext,
    storage: Storage,
    bot: DurableObjectStub<BotBroker>,
    revision: CheckedRevision,
    { runId, event, receivedAt, hidden = [] }: RecordOptions,
  ) =>
  (
    outcome: WorkflowRunOutcome,
    error: string | null,
    logs: ReadonlyArray<string>,
    local = false,
  ) => {
    const label = labelOf(revision)
    ctx.waitUntil(
      (async () => {
        const clean = await redacted(bot, revision, { runId, hidden }, error, logs)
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
            local,
          },
          RUNS_KEPT,
        )
      })().catch((cause: unknown) => log(`${label}: its run was not recorded: ${String(cause)}`)),
    )
  }

/** Record what a finished run's outcome says. */
export const recordOutcome = (record: ReturnType<typeof recorder>, outcome: RunOutcome): void => {
  const { local } = outcome
  if (outcome.outcome === 'completed') record('completed', null, outcome.logs, local)
  else record(outcome.outcome, failure(outcome), 'logs' in outcome ? outcome.logs : [], local)
}
