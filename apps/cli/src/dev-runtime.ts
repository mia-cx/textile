// Runs workflows on this computer as Cloudflare runs their user Workers: the same runtime modules, in
// workerd, with a Worker of its own for each run, whose every request goes to the run's `serve`.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
  type ScriptModule,
  USER_WORKER_COMPATIBILITY_DATE,
  USER_WORKER_COMPATIBILITY_FLAGS,
} from '@textile/isolate/cloud'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

/** Where a project keeps what `textile dev` stores on this computer: its workflows' database. */
export const DEV_DIRECTORY = '.textile'

/** A workflow's code, ready to run. */
export interface DevCode {
  readonly modules: ReadonlyArray<ScriptModule>
  /** Whether it declares the bot's database, which is a local one here. */
  readonly database: boolean
}

/** Answers a request a run's code made. */
export type Serve = (request: Request) => Promise<Response>

export interface DevRuntime {
  /** Run `code` once on `input`, the run's input as JSON, and resolve what the runtime reported. */
  readonly run: (code: DevCode, input: string, serve: Serve) => Promise<string>
  readonly stop: () => Promise<void>
}

/** Names the run a request belongs to, between the Worker below and this process. */
const RUN_HEADER = 'x-textile-run'
const CODE_URL = 'https://code.textile.internal/'

/** Loads each run's code in a Worker of its own, and sends what that requests here, with its run. */
const HOST = `
import { WorkerEntrypoint } from 'cloudflare:workers'

export class Outbound extends WorkerEntrypoint {
  fetch(request) {
    const headers = new Headers(request.headers)
    headers.set('${RUN_HEADER}', this.ctx.props.run)
    return this.env.CLI.fetch(new Request(request, { headers, redirect: 'manual' }))
  }
}

export default {
  async fetch(request, env, ctx) {
    const run = request.headers.get('${RUN_HEADER}') ?? ''
    const code = await env.CLI.fetch('${CODE_URL}', { headers: { '${RUN_HEADER}': run } })
    if (!code.ok) return new Response(null, { status: 404 })
    const { modules, database } = await code.json()
    const worker = env.LOADER.get(run, () => ({
      compatibilityDate: '${USER_WORKER_COMPATIBILITY_DATE}',
      compatibilityFlags: ${JSON.stringify(USER_WORKER_COMPATIBILITY_FLAGS)},
      mainModule: 'entry.js',
      modules,
      env: database ? { DB: env.DB } : {},
      globalOutbound: ctx.exports.Outbound({ props: { run } }),
    }))
    return worker.getEntrypoint().fetch('https://run.internal/', { method: 'POST', body: await request.text() })
  },
}
`

/** Start the runtime for the project in `directory`. */
export const startRuntime = async (directory: string): Promise<DevRuntime> => {
  const runs = new Map<string, { readonly code: DevCode; readonly serve: Serve }>()
  const answer = async (request: Request) => {
    const run = runs.get(request.headers.get(RUN_HEADER) ?? '')
    if (run === undefined) return new Response(null, { status: 403 })
    if (request.url !== CODE_URL) return run.serve(request)
    return Response.json({
      database: run.code.database,
      modules: Object.fromEntries(
        run.code.modules.map(({ name, type, source }) => [
          name,
          type === 'esModule' ? { js: source } : { cjs: source },
        ]),
      ),
    })
  }
  // The workerd Textile tests its runtime in, not the one miniflare brings.
  process.env.MINIFLARE_WORKERD_PATH = createRequire(import.meta.url)('workerd').default
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: HOST,
      compatibilityDate: USER_WORKER_COMPATIBILITY_DATE,
      workerLoaders: { LOADER: {} },
      serviceBindings: { CLI: answer },
      d1Databases: { DB: 'textile-dev' },
      d1Persist: join(directory, DEV_DIRECTORY),
    }),
  )
  await miniflare.ready
  return {
    run: async (code, input, serve) => {
      const run = crypto.randomUUID()
      runs.set(run, { code, serve })
      try {
        const response = await miniflare.dispatchFetch('https://run.internal/', {
          method: 'POST',
          headers: { [RUN_HEADER]: run },
          body: input,
        })
        return await response.text()
      } finally {
        runs.delete(run)
      }
    },
    stop: () => miniflare.dispose(),
  }
}
