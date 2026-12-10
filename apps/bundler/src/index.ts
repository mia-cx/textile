import { createHash, timingSafeEqual } from 'node:crypto'
import { makeBundler, ScriptBuildError, type WorkflowSource } from '@textile/workflow-bundle'
import wasmModule from 'esbuild-wasm/esbuild.wasm'
import * as esbuild from 'esbuild-wasm/esm/browser.js'

interface Env {
  readonly BUNDLER_SECRET?: string
  /** The registry packages install from. Tests point it at a local one. */
  readonly NPM_REGISTRY: string
}

const digest = (text: string) => createHash('sha256').update(text).digest()

const authorized = (request: Request, { BUNDLER_SECRET: secret }: Env) =>
  secret !== undefined &&
  secret !== '' &&
  timingSafeEqual(digest(request.headers.get('Authorization') ?? ''), digest(`Bearer ${secret}`))

/** esbuild's WebAssembly service, started by the first request and shared by every later one. */
let started: Promise<void> | undefined

/**
 * The build this isolate runs now. Builds take turns, so one install's packages and esbuild's heap
 * have the isolate's memory to themselves.
 */
let building: Promise<unknown> = Promise.resolve()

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

/**
 * The bundling Worker. Bot hosts never bundle: they `POST /` a workflow's source, dependencies,
 * and lockfile with `Authorization: Bearer <BUNDLER_SECRET>`, and it answers the bundle and
 * installed packages, or 422 with the issues an agent can fix. `GET /` answers 204 once a caller
 * is let in.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!authorized(request, env)) return new Response('Unauthorized', { status: 401 })
    if (new URL(request.url).pathname !== '/') return new Response(null, { status: 404 })
    if (request.method !== 'POST') return new Response(null, { status: 204 })
    const workflow = workflowOf(await request.json().catch(() => undefined))
    if (workflow === undefined) return new Response('Bad Request', { status: 400 })
    if (started === undefined) {
      const starting = esbuild.initialize({ wasmModule, worker: false })
      // A failed start is forgotten, so the next request starts it again.
      starting.catch(() => {
        if (started === starting) started = undefined
      })
      started = starting
    }
    await started
    const build = building.then(() => makeBundler(esbuild, env.NPM_REGISTRY)(workflow))
    building = build.catch(() => {})
    try {
      return Response.json(await build)
    } catch (error) {
      if (!(error instanceof ScriptBuildError)) throw error
      return Response.json({ message: error.message, issues: error.issues }, { status: 422 })
    }
  },
}
