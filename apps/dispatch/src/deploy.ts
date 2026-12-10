/**
 * Uploads a workflow revision to the dispatch namespace as its own user Worker, through
 * Cloudflare's API. See "Publishing a revision as a user Worker" in
 * apps/docs/research/workers-for-platforms.md.
 */
import { createHash } from 'node:crypto'
import type { ScriptModule } from '@textile/isolate/cloud'
import type { EnabledRevision } from '@textile/storage'
import runtimeJson from '../.runtime/modules.txt'

export const API = 'https://api.cloudflare.com/client/v4'
/**
 * The date user Workers run at. The runtime is tested in the workerd that the pinned wrangler
 * bundles, so it is not later than that.
 */
export const USER_WORKER_COMPATIBILITY_DATE = '2026-10-01'
/** The runtime's entry imports `node:util`, and discord.js Node's built-ins. */
export const USER_WORKER_COMPATIBILITY_FLAGS = ['nodejs_compat']
/** How Cloudflare's upload names each kind of module, as wrangler sends it. */
const CONTENT_TYPES: Record<ScriptModule['type'], string> = {
  esModule: 'application/javascript+module',
  commonJsModule: 'application/javascript',
}

/** The runtime every user Worker carries, built by scripts/runtime.ts. */
const runtime: ReadonlyArray<ScriptModule> = JSON.parse(runtimeJson)

export interface DeployEnv {
  readonly CLOUDFLARE_ACCOUNT_ID: string
  /** The dispatch namespace's name, such as `textile-staging`. */
  readonly DISPATCH_NAMESPACE: string
  /** A Workers Namespace Editor token scoped to that namespace. */
  readonly CLOUDFLARE_NAMESPACE_TOKEN: string
}

/** How many hex digits of the runtime's hash a user Worker's name carries. */
const RUNTIME_VERSION_DIGITS = 10
/**
 * Names the runtime this dispatch Worker uploads. A release that changes it names every user
 * Worker afresh, so each enabled revision is uploaded again, with it, on its next run.
 */
export const RUNTIME_VERSION = createHash('sha256')
  .update(runtimeJson)
  .digest('hex')
  .slice(0, RUNTIME_VERSION_DIGITS)

/** The tag every revision's user Worker under this runtime carries. */
const RUNTIME_TAG = `runtime-${RUNTIME_VERSION}`

/**
 * A revision's user Worker under this runtime. Revisions are immutable, so the name never gets
 * new code, and enabling another revision only moves storage's pointer.
 */
export const scriptName = ({
  workflowId,
  revision,
}: Pick<EnabledRevision, 'workflowId' | 'revision'>) =>
  `wf-${workflowId.replaceAll('-', '')}-${revision}-${RUNTIME_VERSION}`

/** A user Worker's binding of its bot's D1 database, the one binding it may have. */
export interface DatabaseBinding {
  readonly type: 'd1'
  readonly name: 'DB'
  readonly id: string
}

/** The multipart body Cloudflare's script upload takes: metadata, then each module by name. */
export const uploadForm = (
  modules: ReadonlyArray<ScriptModule>,
  tags: ReadonlyArray<string>,
  bindings: ReadonlyArray<DatabaseBinding> = [],
): FormData => {
  const form = new FormData()
  form.set(
    'metadata',
    JSON.stringify({
      main_module: 'entry.js',
      compatibility_date: USER_WORKER_COMPATIBILITY_DATE,
      compatibility_flags: USER_WORKER_COMPATIBILITY_FLAGS,
      tags,
      // Bindings bypass the outbound Worker, so a user Worker gets none of Textile's: only its
      // own bot's database, when its revision declares it.
      bindings,
    }),
  )
  for (const { name, type, source } of modules) {
    form.set(name, new Blob([source], { type: CONTENT_TYPES[type] }), name)
  }
  return form
}

/**
 * Upload `revision` with its bundle as its user Worker, bound to `database`, its bot's, when
 * given. Rejects with Cloudflare's errors.
 */
export const deploy = async (
  env: DeployEnv,
  revision: EnabledRevision,
  bundle: string,
  database?: string,
) => {
  const name = scriptName(revision)
  const modules = [
    ...runtime,
    { name: 'script.js', type: 'commonJsModule', source: bundle } satisfies ScriptModule,
  ]
  const response = await fetch(
    `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/dispatch/namespaces/${env.DISPATCH_NAMESPACE}/scripts/${name}`,
    {
      method: 'PUT',
      headers: { authorization: `Bearer ${env.CLOUDFLARE_NAMESPACE_TOKEN}` },
      body: uploadForm(
        modules,
        [`bot-${revision.botId}`, `workflow-${revision.workflowId}`, RUNTIME_TAG],
        database === undefined ? [] : [{ type: 'd1', name: 'DB', id: database }],
      ),
    },
  )
  const result = (await response.json().catch(() => ({}))) as {
    readonly success?: boolean
    readonly errors?: ReadonlyArray<{ readonly message?: string }>
  }
  if (!response.ok || result.success !== true) {
    const reasons = (result.errors ?? []).map(({ message }) => message).join('; ')
    throw new Error(`Uploading ${name} failed with HTTP ${response.status}: ${reasons}`)
  }
}

/** Short-lived user Workers, for a script or a publish probe: each runs once, then goes. */
const EPHEMERAL = 'ephemeral'
const HOUR_MS = 60 * 60 * 1000

/**
 * The tag a short-lived user Worker uploaded at `at` carries: its hour, so a sweep deletes whole
 * hours that ended long after any run in them did.
 */
export const ephemeralTag = (at: number) => `${EPHEMERAL}-${Math.floor(at / HOUR_MS)}`

/** The dispatch namespace's scripts API: its `result`, or a failure with Cloudflare's errors. */
const namespaceApi = async (env: DeployEnv, path: string, init: RequestInit, what: string) => {
  const response = await fetch(
    `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/dispatch/namespaces/${env.DISPATCH_NAMESPACE}/scripts${path}`,
    { ...init, headers: { authorization: `Bearer ${env.CLOUDFLARE_NAMESPACE_TOKEN}` } },
  )
  const result = (await response.json().catch(() => ({}))) as {
    readonly success?: boolean
    readonly errors?: ReadonlyArray<{ readonly message?: string }>
    readonly result?: unknown
  }
  if (!response.ok || result.success !== true) {
    const reasons = (result.errors ?? []).map(({ message }) => message).join('; ')
    throw new Error(`${what} failed with HTTP ${response.status}: ${reasons}`)
  }
  return result.result
}

/** The names of the user Workers uploaded under this runtime, by the tag each carries. */
export const uploadedUnderRuntime = async (env: DeployEnv) => {
  const listed = await namespaceApi(
    env,
    `?tags=${encodeURIComponent(`${RUNTIME_TAG}:yes`)}`,
    { method: 'GET' },
    'Listing user Workers',
  )
  const scripts = Array.isArray(listed) ? (listed as ReadonlyArray<{ readonly id?: unknown }>) : []
  return new Set(scripts.flatMap(({ id }) => (typeof id === 'string' ? [id] : [])))
}

/**
 * Upload `script` as short-lived user Worker `name`, for bot `botId`, with no bindings. It is
 * deleted after its run, or by `sweepEphemeral` if that never happens.
 */
export const deployEphemeral = (env: DeployEnv, name: string, botId: string, script: string) =>
  namespaceApi(
    env,
    `/${name}`,
    {
      method: 'PUT',
      body: uploadForm(
        [...runtime, { name: 'script.js', type: 'commonJsModule', source: script }],
        [`bot-${botId}`, ephemeralTag(Date.now())],
      ),
    },
    `Uploading ${name}`,
  )

export const deleteEphemeral = (env: DeployEnv, name: string) =>
  namespaceApi(env, `/${name}`, { method: 'DELETE' }, `Deleting ${name}`)

/** How long after its hour ends a short-lived user Worker's hour is swept: far past any run. */
const SWEEP_AFTER_HOURS = 2

/** Delete every short-lived user Worker of the hour that ended `SWEEP_AFTER_HOURS` ago. */
export const sweepEphemeral = (env: DeployEnv, now: number) =>
  namespaceApi(
    env,
    `?tags=${encodeURIComponent(`${ephemeralTag(now - SWEEP_AFTER_HOURS * HOUR_MS)}:yes`)}`,
    { method: 'DELETE' },
    'Sweeping short-lived user Workers',
  )
