import { createHash, timingSafeEqual } from 'node:crypto'
import {
  compileScript,
  makeBundler,
  SCAN_PATH,
  SCRIPT_PATH,
  ScriptBuildError,
  scanSource,
  type WorkflowSource,
} from '@textile/workflow-bundle'
import wasmModule from 'esbuild-wasm/esbuild.wasm'
import * as esbuild from 'esbuild-wasm/esm/browser.js'

interface Env {
  readonly BUNDLER_SECRET?: string
  /** The registry packages install from. Tests point it at a local one. */
  readonly NPM_REGISTRY: string
  /** How long a build's turn lasts, in milliseconds; tests shorten it. */
  readonly BUILD_TURN_MS?: string
}

const digest = (text: string) => createHash('sha256').update(text).digest()

const authorized = (request: Request, { BUNDLER_SECRET: secret }: Env) =>
  secret !== undefined &&
  secret !== '' &&
  timingSafeEqual(digest(request.headers.get('Authorization') ?? ''), digest(`Bearer ${secret}`))

/** esbuild's WebAssembly service, started by the first request and shared by every later one. */
let started: Promise<void> | undefined

/**
 * How long one build holds the isolate before the next goes anyway. No live build runs longer:
 * its install stops at two minutes, and esbuild at the Worker's two-minute CPU limit, past which
 * the runtime ends the isolate. A build whose caller hung up is cancelled without ever settling,
 * so only the clock ends its turn.
 */
const TURN_MS = 250_000

/** The build this isolate runs now, and when its turn began. */
let turn: { readonly finished: Promise<void>; readonly since: number } | undefined

/**
 * Run `build` once no other build holds the isolate, so one install's packages and esbuild's heap
 * have its memory to themselves.
 */
const inTurn = async <A>(turnMs: number, build: () => Promise<A>): Promise<A> => {
  for (let current = turn; current !== undefined; current = turn) {
    const left = current.since + turnMs - Date.now()
    if (left <= 0) break
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      current.finished,
      new Promise((resolve) => {
        timer = setTimeout(resolve, left)
      }),
    ])
    clearTimeout(timer)
  }
  let finish = () => {}
  const mine = { finished: new Promise<void>((resolve) => (finish = resolve)), since: Date.now() }
  turn = mine
  try {
    return await build()
  } finally {
    if (turn === mine) turn = undefined
    finish()
  }
}

const isStrings = (value: unknown): value is Record<string, string> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((spec) => typeof spec === 'string')

const workflowOf = (body: unknown): WorkflowSource | undefined => {
  if (typeof body !== 'object' || body === null) return undefined
  const { source, dependencies, lockfile } = body as Record<string, unknown>
  if (typeof source !== 'string' || !isStrings(dependencies)) return undefined
  if (lockfile !== undefined && typeof lockfile !== 'string') return undefined
  return { source, dependencies, ...(lockfile !== undefined && { lockfile }) }
}

const sourceOf = (body: unknown) =>
  typeof body === 'object' && body !== null && 'source' in body && typeof body.source === 'string'
    ? body.source
    : undefined

/** esbuild's WebAssembly service, started on first use. A failed start is tried again next time. */
const ready = () => {
  if (started === undefined) {
    const starting = esbuild.initialize({ wasmModule, worker: false })
    starting.catch(() => {
      if (started === starting) started = undefined
    })
    started = starting
  }
  return started
}

/** What `work` answered, or 422 with the issues an agent can fix. */
const answered = async (work: () => Promise<unknown>) => {
  try {
    return Response.json(await work())
  } catch (error) {
    if (!(error instanceof ScriptBuildError)) throw error
    return Response.json({ message: error.message, issues: error.issues }, { status: 422 })
  }
}

/**
 * The bundling Worker. Bot hosts and central never bundle; with `Authorization: Bearer
 * <BUNDLER_SECRET>`, they `POST`:
 *
 * - `/`: a workflow's source, dependencies, and lockfile. It answers the bundle and installed
 *   packages, taking turns with other builds.
 * - `/script`: a one-off script's source, which it answers compiled, as `{ code }`.
 * - `/ids`: a source, whose hard-coded Discord IDs and collectors it answers as `{ ids, collectors }`.
 *
 * Each answers 422 with the issues an agent can fix. `GET /` answers 204 once a caller is let in.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!authorized(request, env)) return new Response('Unauthorized', { status: 401 })
    const { pathname } = new URL(request.url)
    if (pathname !== '/' && pathname !== SCRIPT_PATH && pathname !== SCAN_PATH) {
      return new Response(null, { status: 404 })
    }
    if (request.method !== 'POST') return new Response(null, { status: 204 })
    const body: unknown = await request.json().catch(() => undefined)
    if (pathname !== '/') {
      const source = sourceOf(body)
      if (source === undefined) return new Response('Bad Request', { status: 400 })
      await ready()
      return answered(async () =>
        pathname === SCRIPT_PATH
          ? { code: await compileScript(source, esbuild) }
          : await scanSource(source, esbuild),
      )
    }
    const workflow = workflowOf(body)
    if (workflow === undefined) return new Response('Bad Request', { status: 400 })
    await ready()
    const turnMs = env.BUILD_TURN_MS === undefined ? TURN_MS : Number(env.BUILD_TURN_MS)
    return answered(() => inTurn(turnMs, () => makeBundler(esbuild, env.NPM_REGISTRY)(workflow)))
  },
}
