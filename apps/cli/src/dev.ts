// `textile dev`: the project's workflows on this computer, against the live events of a dev bot, loaded
// again on save. Textile still decides what runs: the project is deployed first, and each run of a
// deployed workflow comes here with its event, while what its code requests goes back to be served
// under the deployed grants. apps/docs/research/local-development.md has the design.
import { type FSWatcher, watch } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import {
  causeOf,
  failure,
  projectBundler,
  redactor,
  reportedOutcome,
  ScriptBuildError,
  scriptModule,
  withSecrets,
} from '@textile/isolate/dev'
import { loadRuntime } from '@textile/isolate/runtime'
import { findBot } from './bot.ts'
import { CONFIG_FILE, readConfig, targetOf, type WorkflowConfig } from './config.ts'
import { type DeployOptions, deploy } from './deploy.ts'
import { DEV_DIRECTORY, type DevCode, type Serve, startRuntime } from './dev-runtime.ts'
import { connectDev, type DevConnection } from './dev-socket.ts'
import { plainLines } from './operate.ts'
import { type PublishedCode, readWorkflow } from './project.ts'
import { RelayError } from './relay.ts'

const DEFAULT_ENVIRONMENT = 'dev'
/** Folders whose changes aren't the project's. */
const UNWATCHED = ['node_modules', '.git', DEV_DIRECTORY]
/** An editor saves a file in several steps, and a branch switch many files at once. */
const SETTLE_MS = 100

export interface DevOptions extends DeployOptions {
  /** Ends it. */
  readonly signal: AbortSignal
}

/** A workflow as the project has it now, built and loaded once. */
interface Built {
  readonly config: WorkflowConfig
  readonly published: PublishedCode
  readonly code: DevCode
  /** What Textile has to know before it sends the right runs: a change to it takes a deploy. */
  readonly terms: string
}

/** The environment's bot changed under a session, whose connections are the old one's. */
class OtherBotError extends RelayError {}

const refuse: Serve = async () =>
  Response.json(
    { code: 0, message: 'A workflow calls Discord only from its listeners.' },
    { status: 403 },
  )

/**
 * Call `changed` whenever a file of the project in `directory` changes, until `signal` aborts. Each
 * folder is watched by itself, so the thousands in node_modules never are.
 */
const watchProject = async (directory: string, signal: AbortSignal, changed: () => void) => {
  const folders = new Map<string, FSWatcher>()
  const watchFolders = async () => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const { name } = entry
      if (!entry.isDirectory() || UNWATCHED.includes(name) || folders.has(name)) continue
      const watcher = watch(join(directory, name), { recursive: true, signal }, changed)
      // As when the folder goes away, which the project's own watcher tells.
      watcher.on('error', () => {})
      folders.set(name, watcher)
    }
  }
  watch(directory, { signal }, (_event, filename) => {
    if (filename === null || UNWATCHED.includes(filename)) return
    // One deleted and made again, as by a branch switch, needs a new watcher.
    folders.get(filename)?.close()
    folders.delete(filename)
    // Loading again says what's wrong with a project folder that can't be read.
    void watchFolders().then(changed, changed)
  })
  await watchFolders()
}

/** Run the project in `directory` until `signal` aborts. Resolves false when the person said no. */
export const dev = async ({ signal, ...options }: DevOptions) => {
  const { directory, environment = DEFAULT_ENVIRONMENT, print } = options
  const target = targetOf(await readConfig(directory), environment)
  const bundler = projectBundler()
  const [runtime, runtimeModules] = await Promise.all([startRuntime(directory), loadRuntime()])
  const secretsFile = `.env.${environment}`

  const build = async (config: WorkflowConfig): Promise<Built> => {
    const { name, main, database } = config
    const published = await readWorkflow(directory, main)
    const { bundle } = await bundler(published).catch((error: unknown) => {
      if (!(error instanceof ScriptBuildError)) throw error
      throw new RelayError([`${name}: ${error.message}`, ...error.issues].join('\n  '))
    })
    const code = { modules: [...runtimeModules, scriptModule(bundle)], database }
    const input = { user: { id: target.applicationId }, probe: true }
    const report = reportedOutcome(
      JSON.parse(await runtime.run(code, JSON.stringify(input), refuse)),
    )
    if (report.outcome !== 'completed') {
      throw new RelayError(`${name} doesn't load: ${plainLines(failure(report)).join('\n  ')}`)
    }
    return { config, published, code, terms: JSON.stringify([config, report.result]) }
  }
  const buildAll = async () => {
    const config = await readConfig(directory)
    if (targetOf(config, environment).applicationId !== target.applicationId) {
      throw new OtherBotError(
        `Stopped: ${CONFIG_FILE} names another bot for ${environment} now. Run textile dev again.`,
      )
    }
    const { workflows } = config
    return new Map(
      await Promise.all(workflows.map(async (each) => [each.name, await build(each)] as const)),
    )
  }

  /** The values of the secrets the project's workflows read, which are this computer's own. */
  const readSecrets = async () => {
    const text = await readFile(join(directory, secretsFile), 'utf8').catch(() => '')
    return new Map(
      Object.entries(parseEnv(text)).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, value] as const],
      ),
    )
  }
  const nameUnset = (built: ReadonlyMap<string, Built>, values: ReadonlyMap<string, string>) => {
    for (const { config } of built.values()) {
      const unset = config.secrets.filter((name) => !values.has(name))
      if (unset.length > 0) {
        print(`${secretsFile} has no ${unset.join(' or ')}, which ${config.name} reads.`)
      }
    }
  }

  let current: ReadonlyMap<string, Built> = new Map()
  let secrets: ReadonlyMap<string, string> = new Map()

  /** Run workflow `name` as it is now, say how it went, and resolve its report. */
  const run = async (name: string, input: string, serve: Serve) => {
    const built = current.get(name)
    const started = performance.now()
    const values = secrets
    const declared = built?.config.secrets ?? []
    const report =
      built === undefined
        ? threw('The project has no such workflow now.')
        : await runtime
            .run(
              built.code,
              input,
              withSecrets(
                serve,
                declared,
                async () => values,
                [],
                () => {},
              ),
            )
            .then(reportOf, (error: unknown) => threw(String(error)))
    // Textile records what the run says, and redacts only the bot's stored secrets from it. The
    // result stays whole: it can be a route's answer.
    const redact = redactor(declared.flatMap((secret) => values.get(secret) || []))
    const logs = report.logs.map(redact)
    const outcome =
      report.outcome === 'completed'
        ? { ...report, logs }
        : { ...report, logs, error: { ...report.error, message: redact(report.error.message) } }
    const took = Math.round(performance.now() - started)
    const asked = JSON.parse(input)
    const cause = 'request' in asked ? `HTTP ${asked.request.method}` : causeOf(asked)
    print(`${name}: ${cause} ${outcome.outcome} in ${took} ms`)
    const said = outcome.outcome === 'completed' ? logs : [...logs, failure(outcome)]
    for (const line of said.flatMap(plainLines)) print(`  ${line}`)
    return JSON.stringify(outcome)
  }

  const connections = new Map<string, DevConnection>()
  const stopped = new AbortController()
  const ending = AbortSignal.any([signal, stopped.signal])
  /** Connect the workflows the project has now, and drop those it no longer has. */
  const connect = async () => {
    const { acting } = await findBot(target)
    for (const [name, connection] of connections) {
      if (current.has(name)) continue
      connection.close()
      connections.delete(name)
    }
    for (const workflow of current.keys()) {
      if (connections.has(workflow)) continue
      const connection = await connectDev({
        acting,
        workflow,
        print,
        onRun: (input, serve) => run(workflow, input, serve),
        onEnd: (reason) => stopped.abort(new RelayError(`Stopped: ${reason}.`)),
      })
      connections.set(workflow, connection)
    }
  }

  /** Take the project as it is on disk now. Resolves false when a deploy it needs was turned down. */
  const load = async () => {
    const built = await buildAll()
    const values = await readSecrets()
    const changed = [...built].filter(([name, { published }]) => {
      const before = current.get(name)?.published
      return before === undefined || JSON.stringify(published) !== JSON.stringify(before)
    })
    const terms = (of: ReadonlyMap<string, Built>) => [...of.values()].map((each) => each.terms)
    const redeploys = terms(built).join('\n') !== terms(current).join('\n')
    if (redeploys && !(await deploy({ ...options, environment }))) return false
    current = built
    secrets = values
    // Also after a connection failed on an earlier save.
    if (redeploys || [...built.keys()].some((name) => !connections.has(name))) await connect()
    nameUnset(built, values)
    if (changed.length > 0) print(`Loaded ${changed.map(([name]) => name).join(', ')}`)
    return true
  }

  try {
    if (!(await load())) return false
    print('Running on this computer. Save a file to load it again, or press Ctrl-C to stop.')
    let settling: NodeJS.Timeout | undefined
    let loading = Promise.resolve()
    const reload = () => {
      loading = loading.then(async () => {
        try {
          if (!(await load())) print('The last version that loaded keeps running.')
        } catch (error) {
          if (error instanceof OtherBotError || !(error instanceof RelayError)) {
            return stopped.abort(error)
          }
          print(`${error.message}\nThe last version that loaded keeps running.`)
        }
      })
    }
    await watchProject(directory, ending, () => {
      clearTimeout(settling)
      settling = setTimeout(reload, SETTLE_MS)
    })
    if (!ending.aborted) {
      await new Promise((resolve) => ending.addEventListener('abort', resolve, { once: true }))
    }
    clearTimeout(settling)
    await loading
    if (stopped.signal.aborted) throw stopped.signal.reason
    print('Stopped. The bot runs what was last deployed.')
    return true
  } finally {
    for (const connection of connections.values()) connection.close()
    await runtime.stop()
  }
}

/** The report of a run that failed with `message`, in the form Textile takes from a runtime. */
const threw = (message: string) =>
  ({ outcome: 'threw', error: { name: 'Error', message }, logs: [] }) as const

/** What the runtime said of a run in `text`. */
const reportOf = (text: string) => {
  try {
    const report = reportedOutcome(JSON.parse(text))
    return 'logs' in report ? report : threw(failure(report))
  } catch {
    return threw(`The run ended without a report: ${text}`)
  }
}
