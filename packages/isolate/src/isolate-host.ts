import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Broker } from './broker.ts'
import type { ScriptModule } from './bundle.ts'
import { reportedOutcome } from './runs.ts'

interface Workerd {
  /** The platform binary's path. */
  readonly default: string
  readonly compatibilityDate: string
}

/** Loaded on first use: it throws on a platform with no workerd build, which must not stop the relay. */
const loadWorkerd = (): Workerd => createRequire(import.meta.url)('workerd')

/** V8 aborts the process past this heap, so a memory hog takes down only its own bot's process. */
const HEAP_LIMIT_MB = 256
const RESULT_LIMIT_BYTES = 1024 * 1024
const STDERR_TAIL_BYTES = 4 * 1024
const STARTUP_RETRY_MS = 10
/** Enough that a host with few CPUs still runs one bot's runaway beside other bots' work. */
const MIN_CONCURRENCY = 4

/** A Gateway dispatch: its event name and data. */
export interface GatewayEvent {
  readonly t: string
  readonly d: Record<string, unknown>
}

/**
 * What the bot host's Gateway cache held for an event before it applied, which the isolate seeds
 * discord.js's managers with: raw Discord objects, any of them missing. Bot hosts build it
 * (`GatewaySlice` in @textile/bot-host).
 */
export interface GatewaySlice {
  /** The event's guild: its ID, name, icon, owner, and roles. */
  readonly guild?: Record<string, unknown>
  /** The event's channel or thread. */
  readonly channel?: Record<string, unknown>
  /** The type of the channel or thread the event is in, known even without the channel. */
  readonly channelType?: number
  /** A thread's parent channel. */
  readonly parent?: Record<string, unknown>
  /** The member who acted, or whom the event is about, with their roles. */
  readonly member?: Record<string, unknown>
  /**
   * That member's voice state while they are in a voice channel: for a voice state update, the
   * state it changes.
   */
  readonly voiceState?: Record<string, unknown>
  /** The voice channel that state is in, when it isn't the event's channel. */
  readonly voiceChannel?: Record<string, unknown>
  /** The bot's own member in the event's guild. */
  readonly me?: Record<string, unknown>
  /** The message an update or delete changes, as it was. */
  readonly message?: Record<string, unknown>
}

/** A Gateway dispatch to run a workflow's listeners on, with its cache slice when there is one. */
export interface EventInput {
  readonly event: GatewayEvent
  readonly slice?: GatewaySlice
}

/** An inbound HTTP request for a workflow's fetch handler. */
export interface RouteRequest {
  readonly method: string
  /** The public URL the caller requested. */
  readonly url: string
  readonly headers: ReadonlyArray<readonly [string, string]>
  /** The exact bytes the caller sent, in base64. */
  readonly body: string
}

/** What a fetch handler answered, as its run reports it: untrusted agent output. */
export interface RouteResult {
  readonly status: number
  readonly contentType: string | null
  /** In base64. */
  readonly body: string
}

/** One firing of a workflow's cron schedule. */
export interface ScheduleTick {
  readonly cron: string
  /** When it was due, as an ISO 8601 string. Well in the past when a missed tick catches up. */
  readonly scheduledAt: string
}

/** One firing of work a workflow scheduled with `schedule()`: a call of one of its exports. */
export interface ScheduledCall {
  readonly id: string
  /** The name of the top-level export it calls. */
  readonly handler: string
  /** What the export is called with, as JSON parses it. */
  readonly payload: unknown
  /** When it was due, as an ISO 8601 string. */
  readonly scheduledAt: string
}

/** What a workflow runs for: a Gateway event, a cron tick, or work it scheduled. */
export type WorkflowTrigger =
  | EventInput
  | { readonly tick: ScheduleTick }
  | { readonly scheduled: ScheduledCall }

export type ScriptOutcome =
  | {
      readonly outcome: 'completed'
      readonly result: unknown
      readonly logs: ReadonlyArray<string>
    }
  | {
      readonly outcome: 'threw'
      readonly error: { readonly name: string; readonly message: string }
      readonly logs: ReadonlyArray<string>
    }
  | { readonly outcome: 'timed_out'; readonly timeoutMs: number }
  | { readonly outcome: 'crashed'; readonly message: string }

export interface ScriptExecution {
  /** The bot it runs for. Bots take turns at process slots, so none can hold them all. */
  readonly botId: string
  /**
   * Executions with the same queue run one at a time, in order; others run side by side. Scripts
   * queue per bot, workflow events per bot and guild.
   */
  readonly queue: string
  /** The bot's own user object, which the isolate's client reports as `client.user`. */
  readonly botUser: unknown
  /** From `prepareScript`; the first is the entry module. */
  readonly modules: ReadonlyArray<ScriptModule>
  /**
   * What to run. Omitted, the script's default export; `event`, a workflow's listeners for one
   * Gateway dispatch, seeded with its `slice`; `tick`, its `schedule` listeners for one firing of
   * a cron schedule; `scheduled`, the export one of its schedules calls; `request`, its fetch
   * handler, answering with a `RouteResult`; `probe`, a report of the events, intents, and
   * schedules a workflow's clients declare, whether it has a fetch handler, and the features it
   * declares settings for.
   */
  readonly input?: WorkflowTrigger | { readonly request: RouteRequest } | { readonly probe: true }
  /**
   * Takes a slot set aside for interactions, which Discord expects answered within three seconds,
   * so it never waits behind ordinary runs.
   */
  readonly urgent?: boolean
  /**
   * Skipped, rejecting, when it can't start within this long of being run, waiting for its queue
   * and then a slot, as for an answer that would be late.
   */
  readonly admitWithinMs?: number
  readonly timeoutMs: number
  readonly broker: Broker
  readonly signal?: AbortSignal
}

/** The isolate's workerd config: the script's modules, plus the broker as its only way out. */
const configFor = (
  workerd: Workerd,
  modules: ReadonlyArray<ScriptModule>,
  brokerSocket: string,
  runSocket: string,
) => `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    ( name = "script", worker = (
        modules = [${modules.map(({ name, type }) => `(name = "${name}", ${type} = embed "${name}")`).join(', ')}],
        compatibilityDate = "${workerd.compatibilityDate}",
        globalOutbound = "broker" ) ),
    ( name = "broker", external = (address = "unix:${brokerSocket}", http = (style = proxy)) )
  ],
  sockets = [(name = "run", address = "unix:${runSocket}", http = (), service = "script")],
  v8Flags = ["--max-old-space-size=${HEAP_LIMIT_MB}"]
);
`

/**
 * Serves the broker to workerd. Proxy-style requests carry the full URL the isolate fetched, and
 * no `Host` header. `signal` ends the execution, aborting whatever the broker still has in flight.
 */
const serveBroker = (broker: Broker, signal: AbortSignal) =>
  createServer({ requireHostHeader: false }, async (incoming, outgoing) => {
    try {
      const headers = new Headers()
      for (const [name, value] of Object.entries(incoming.headers)) {
        for (const item of Array.isArray(value) ? value : [value ?? '']) headers.append(name, item)
      }
      // HTTP's own rule for whether a request has a body; bodyless writes like reactions send none.
      const hasBody =
        incoming.headers['transfer-encoding'] !== undefined ||
        Number(incoming.headers['content-length'] ?? 0) > 0
      const response = await broker(
        new Request(incoming.url ?? '', {
          method: incoming.method ?? 'GET',
          headers,
          signal,
          ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: 'half' } : {}),
        }),
      )
      outgoing.writeHead(response.status, [...response.headers].flat())
      if (response.body === null) outgoing.end()
      // A body that fails midway resets the isolate's connection, which its fetch reports.
      else await pipeline(Readable.fromWeb(response.body), outgoing).catch(() => undefined)
    } catch {
      if (outgoing.headersSent) outgoing.destroy()
      else outgoing.writeHead(502).end()
    }
  })

const listen = (server: Server, path: string) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })

const readLimited = async (response: IncomingMessage) => {
  response.setEncoding('utf8')
  let body = ''
  for await (const chunk of response as AsyncIterable<string>) {
    body += chunk
    if (Buffer.byteLength(body) > RESULT_LIMIT_BYTES) {
      response.destroy()
      return undefined
    }
  }
  return body
}

/** Send the one request that runs the script, waiting for workerd to open its socket first. */
const invoke = async (socketPath: string, payload: string, signal: AbortSignal) => {
  for (;;) {
    try {
      return await new Promise<string | undefined>((resolve, reject) => {
        const request = httpRequest({ socketPath, path: '/', method: 'POST', signal }, (response) =>
          readLimited(response).then(resolve, reject),
        )
        request.on('error', reject)
        request.end(payload)
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error
      await sleep(STARTUP_RETRY_MS, undefined, { signal })
    }
  }
}

/** The entry module answers with an outcome; anything else is workerd's own error page. */
const parseOutcome = (body: string | undefined, stderr: () => string): ScriptOutcome => {
  if (body === undefined) {
    return {
      outcome: 'crashed',
      message: `The script's result exceeded ${RESULT_LIMIT_BYTES} bytes.`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return {
      outcome: 'crashed',
      // Whole: the record redacts it before cutting it to size.
      message: `The script ended without a result: ${body}\n${stderr()}`.trim(),
    }
  }
  return reportedOutcome(parsed)
}

/**
 * Run one script in a fresh workerd process, killed at the deadline.
 *
 * Self-hosted workerd enforces no CPU limit, and one spinning isolate stalls its whole process, so
 * the process boundary is the limit: each execution gets its own process and its own broker socket.
 * Both sockets live in a private temporary directory, and the token never enters it.
 */
const execute = async (execution: ScriptExecution): Promise<ScriptOutcome> => {
  const dir = await mkdtemp(join(tmpdir(), 'textile-script-'))
  const brokerSocket = join(dir, 'broker.sock')
  const runSocket = join(dir, 'run.sock')
  const stop = new AbortController()
  const signal =
    execution.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, execution.signal])
  const server = serveBroker(execution.broker, signal)
  let stderr = ''
  try {
    let workerd: Workerd
    try {
      workerd = loadWorkerd()
    } catch (error) {
      return { outcome: 'crashed', message: `workerd is unavailable here: ${String(error)}` }
    }
    await listen(server, brokerSocket)
    for (const { name, source } of execution.modules) await writeFile(join(dir, name), source)
    await writeFile(
      join(dir, 'config.capnp'),
      configFor(workerd, execution.modules, brokerSocket, runSocket),
    )
    // Abandoned during setup: reject as the abort listener below would, rather than spawn a
    // process the signal kills at once and report it as a crash.
    execution.signal?.throwIfAborted()
    const child = spawn(workerd.default, ['serve', 'config.capnp'], {
      cwd: dir,
      env: {},
      stdio: ['ignore', 'ignore', 'pipe'],
      signal,
      killSignal: 'SIGKILL',
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_BYTES)
    })

    return await new Promise<ScriptOutcome>((resolve, reject) => {
      const timer = setTimeout(
        () => resolve({ outcome: 'timed_out', timeoutMs: execution.timeoutMs }),
        execution.timeoutMs,
      )
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
      let dropped = ''
      child.once('error', (error) => {
        if (!signal.aborted) {
          resolve({ outcome: 'crashed', message: `workerd did not start: ${error.message}` })
        }
      })
      child.once('exit', (code, exitSignal) =>
        resolve({
          outcome: 'crashed',
          message:
            `workerd exited (${code ?? exitSignal}) before the script finished.${dropped}\n${stderr}`.trim(),
        }),
      )
      invoke(
        runSocket,
        JSON.stringify({ user: execution.botUser, ...execution.input }),
        signal,
      ).then(
        (body) => resolve(parseOutcome(body, () => stderr)),
        // The connection dropped: workerd died or is dying. Its exit reports why, with stderr.
        (error: unknown) => {
          if (signal.aborted) return
          dropped = ` The connection to it failed: ${String(error)}.`
          child.kill('SIGKILL')
        },
      )
      // Removed when this execution ends: a workflow's signal outlives thousands of them.
      execution.signal?.addEventListener('abort', () => reject(execution.signal?.reason), {
        once: true,
        signal: stop.signal,
      })
    })
  } finally {
    stop.abort()
    server.closeAllConnections()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

export interface IsolateHost {
  readonly run: (execution: ScriptExecution) => Promise<ScriptOutcome>
}

/**
 * Process slots. A bot within its share, half the slots, takes any free slot; a bot past it takes
 * one only while another stays free for a different bot. Freed slots go to waiting bots in turn,
 * so no bot can hold them all and a busy bot still uses the capacity nobody else needs.
 */
const slots = (size: number) => {
  const share = Math.max(1, Math.floor(size / 2))
  let free = size
  /** Slots each bot holds. */
  const held = new Map<string, number>()
  /** Each waiting bot's line, in the order bots get their next turn. */
  const waiting = new Map<string, Array<() => void>>()
  const canTake = (botId: string) => free > 1 || (free > 0 && (held.get(botId) ?? 0) < share)
  const take = (botId: string) => {
    free -= 1
    held.set(botId, (held.get(botId) ?? 0) + 1)
  }
  /** Admit the oldest run of each waiting bot that may take a slot, in turn. */
  const grant = () => {
    for (const [botId, [first, ...rest]] of waiting) {
      if (first === undefined || !canTake(botId)) continue
      waiting.delete(botId)
      if (rest.length > 0) waiting.set(botId, rest)
      take(botId)
      first()
      return grant()
    }
  }
  return {
    /** Wait for a slot, giving up after `withinMs` or once `signal` aborts. */
    acquire: (botId: string, withinMs?: number, signal?: AbortSignal) => {
      // A bot's runs start in order, so one with a line joins its end.
      if (!waiting.has(botId) && canTake(botId)) {
        take(botId)
        return Promise.resolve()
      }
      return new Promise<void>((resolve, reject) => {
        const admit = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abandon)
          resolve()
        }
        const withdraw = (reason: unknown) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abandon)
          const rest = (waiting.get(botId) ?? []).filter((waiter) => waiter !== admit)
          if (rest.length > 0) waiting.set(botId, rest)
          else waiting.delete(botId)
          reject(reason)
        }
        const abandon = () => withdraw(signal?.reason)
        const timer =
          withinMs === undefined
            ? undefined
            : setTimeout(() => withdraw(new Error('No process slot freed in time.')), withinMs)
        signal?.addEventListener('abort', abandon, { once: true })
        waiting.set(botId, [...(waiting.get(botId) ?? []), admit])
      })
    },
    // The releasing bot goes to the back of the line, behind every bot still waiting for a turn.
    release: (botId: string) => {
      free += 1
      const count = (held.get(botId) ?? 1) - 1
      if (count === 0) held.delete(botId)
      else held.set(botId, count)
      const own = waiting.get(botId)
      if (own !== undefined) {
        waiting.delete(botId)
        waiting.set(botId, own)
      }
      grant()
    },
  }
}

/** How a run waits its turn: `ScriptExecution`'s queue, bot, urgency, and admission. */
export type Queued = Pick<
  ScriptExecution,
  'botId' | 'queue' | 'urgent' | 'admitWithinMs' | 'signal'
>

/**
 * Runs work one at a time per queue, with at most `concurrency` ordinary runs and as many urgent
 * ones at once, shared fairly between bots. `run` enqueues before it returns, so callers keep
 * order, and rejects without running `work` when it can't start within `admitWithinMs`.
 */
export const makeRunQueue = (concurrency: number) => {
  const queues = new Map<string, Promise<unknown>>()
  const ordinary = slots(concurrency)
  const urgent = slots(concurrency)
  return {
    run: <A>(queued: Queued, work: () => Promise<A>): Promise<A> => {
      const previous = queues.get(queued.queue) ?? Promise.resolve()
      const pool = queued.urgent ? urgent : ordinary
      const { admitWithinMs } = queued
      const deadline = admitWithinMs === undefined ? undefined : Date.now() + admitWithinMs
      const current = previous.then(async () => {
        queued.signal?.throwIfAborted()
        const left = deadline === undefined ? undefined : deadline - Date.now()
        if (left !== undefined && left <= 0) {
          throw new Error(`It could not start within ${admitWithinMs} ms.`)
        }
        await pool.acquire(queued.botId, left, queued.signal)
        try {
          queued.signal?.throwIfAborted()
          return await work()
        } finally {
          pool.release(queued.botId)
        }
      })
      const settled = current.catch(() => undefined)
      queues.set(queued.queue, settled)
      void settled.then(() => {
        if (queues.get(queued.queue) === settled) queues.delete(queued.queue)
      })
      return current
    },
  }
}

/**
 * Runs executions one at a time per queue, each in its own workerd process, with at most
 * `concurrency` ordinary processes and as many urgent ones at once.
 */
export const makeIsolateHost = (
  concurrency = Math.max(MIN_CONCURRENCY, availableParallelism()),
): IsolateHost => {
  const queue = makeRunQueue(concurrency)
  return { run: (execution) => queue.run(execution, () => execute(execution)) }
}
