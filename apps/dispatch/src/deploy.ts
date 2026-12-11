/**
 * Uploads a workflow revision to the dispatch namespace as its own user Worker, through
 * Cloudflare's API. See "Publishing a revision as a user Worker" in
 * apps/docs/research/workers-for-platforms.md.
 */
import { createHash } from 'node:crypto'
import type { DispatchedRevision, ScriptModule } from '@textile/isolate/cloud'
import type { ActivityFile, EnabledRevision } from '@textile/storage'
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

/** The tag every user Worker of workflow `workflowId` carries, under any runtime. */
const workflowTag = (workflowId: string) => `workflow-${workflowId}`

/** The tags a revision's user Worker carries: its bot's, its workflow's, and its runtime's. */
const revisionTags = ({ botId, workflowId }: Pick<EnabledRevision, 'botId' | 'workflowId'>) => [
  `bot-${botId}`,
  workflowTag(workflowId),
  RUNTIME_TAG,
]

/** What every revision's user Worker's name starts with, under any runtime. */
export const REVISION_PREFIX = 'wf-'

/**
 * A revision's user Worker under this runtime. Revisions are immutable, so the name never gets
 * new code: uploading it again only brings it back.
 */
export const scriptName = ({
  workflowId,
  revision,
}: Pick<EnabledRevision, 'workflowId' | 'revision'>) =>
  `${REVISION_PREFIX}${workflowId.replaceAll('-', '')}-${revision}-${RUNTIME_VERSION}`

/**
 * A user Worker's own bindings, the only ones it may have: its bot's D1 database, and its
 * Activity's static files.
 */
export type UserWorkerBinding =
  | { readonly type: 'd1'; readonly name: 'DB'; readonly id: string }
  | { readonly type: 'assets'; readonly name: 'ASSETS' }

/**
 * How a user Worker serves its Activity's files. It runs first for every request, so a run's post
 * is never answered with a file; the runtime hands each GET to `ASSETS`. A path with no file is
 * the Activity's own route, so it gets index.html.
 */
const ASSETS_CONFIG = {
  html_handling: 'auto-trailing-slash',
  not_found_handling: 'single-page-application',
  run_worker_first: true,
}

/** The multipart body Cloudflare's script upload takes: metadata, then each module by name. */
export const uploadForm = (
  modules: ReadonlyArray<ScriptModule>,
  tags: ReadonlyArray<string>,
  bindings: ReadonlyArray<UserWorkerBinding> = [],
  /** The completion token of its Activity files' upload. */
  assets?: string,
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
      // own bot's database, when its revision declares it, and its own files.
      bindings,
      ...(assets === undefined ? {} : { assets: { jwt: assets, config: ASSETS_CONFIG } }),
    }),
  )
  for (const { name, type, source } of modules) {
    form.set(name, new Blob([source], { type: CONTENT_TYPES[type] }), name)
  }
  return form
}

/** Cloudflare refused a call: its message names the call, the status, and Cloudflare's reasons. */
export class CloudflareError extends Error {
  override name = 'CloudflareError'
}

/** Cloudflare's answer, or a failure naming `what` with its errors. */
const cloudflareResult = async (response: Response, what: string) => {
  const result = (await response.json().catch(() => ({}))) as {
    readonly success?: boolean
    readonly errors?: ReadonlyArray<{ readonly message?: string }>
    readonly result?: unknown
  }
  if (!response.ok || result.success !== true) {
    const reasons = (result.errors ?? []).map(({ message }) => message).join('; ')
    throw new CloudflareError(`${what} failed with HTTP ${response.status}: ${reasons}`)
  }
  return result.result
}

/** How many hex digits of a file's SHA-256 its upload names it by, as Cloudflare takes it. */
const ASSET_HASH_DIGITS = 32

/** A file's name in an upload: its base64 and extension hashed, as wrangler names it. */
const assetHash = ({ path, base64 }: ActivityFile) =>
  createHash('sha256')
    .update(base64 + path.slice(path.lastIndexOf('.') + 1))
    .digest('hex')
    .slice(0, ASSET_HASH_DIGITS)

/**
 * Upload user Worker `name`'s Activity files, then the completion token its script upload names
 * them by. Files Cloudflare already holds are not sent again.
 */
const uploadAssets = async (
  env: DeployEnv,
  name: string,
  files: ReadonlyArray<ActivityFile>,
): Promise<string> => {
  const byHash = new Map(files.map((file) => [assetHash(file), file]))
  const session = (await cloudflareResult(
    await fetch(
      `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/dispatch/namespaces/${env.DISPATCH_NAMESPACE}/scripts/${name}/assets-upload-session`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.CLOUDFLARE_NAMESPACE_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          manifest: Object.fromEntries(
            files.map((file) => [
              file.path,
              { hash: assetHash(file), size: Buffer.from(file.base64, 'base64').length },
            ]),
          ),
        }),
      },
    ),
    `Starting ${name}'s Activity upload`,
  )) as { readonly jwt: string; readonly buckets?: ReadonlyArray<ReadonlyArray<string>> }
  let completion = session.jwt
  for (const bucket of session.buckets ?? []) {
    const form = new FormData()
    for (const hash of bucket) {
      const file = byHash.get(hash)
      if (file === undefined) throw new Error(`Cloudflare asked for a file ${name} lacks.`)
      form.set(hash, new File([file.base64], hash, { type: file.contentType }))
    }
    const uploaded = (await cloudflareResult(
      await fetch(
        `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/assets/upload?base64=true`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${session.jwt}` },
          body: form,
        },
      ),
      `Uploading ${name}'s Activity files`,
    )) as { readonly jwt?: string } | null
    // The last bucket's answer carries the completion token.
    if (typeof uploaded?.jwt === 'string') completion = uploaded.jwt
  }
  return completion
}

/**
 * Upload `revision` with its bundle as its user Worker, bound to `database`, its bot's, when
 * given, and serving `files`, its Activity's, when it carries one. Rejects with Cloudflare's
 * errors.
 */
export const deploy = async (
  env: DeployEnv,
  revision: DispatchedRevision,
  bundle: string,
  database?: string,
  files: ReadonlyArray<ActivityFile> = [],
) => {
  const name = scriptName(revision)
  const modules = [
    ...runtime,
    { name: 'script.js', type: 'commonJsModule', source: bundle } satisfies ScriptModule,
  ]
  const assets = files.length === 0 ? undefined : await uploadAssets(env, name, files)
  const bindings: ReadonlyArray<UserWorkerBinding> = [
    ...(database === undefined ? [] : [{ type: 'd1', name: 'DB', id: database } as const]),
    ...(assets === undefined ? [] : [{ type: 'assets', name: 'ASSETS' } as const]),
  ]
  await cloudflareResult(
    await fetch(
      `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/dispatch/namespaces/${env.DISPATCH_NAMESPACE}/scripts/${name}`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${env.CLOUDFLARE_NAMESPACE_TOKEN}` },
        body: uploadForm(modules, revisionTags(revision), bindings, assets),
      },
    ),
    `Uploading ${name}`,
  )
}

/** Short-lived user Workers, for a script or a publish probe: each runs once, then goes. */
const EPHEMERAL = 'ephemeral'
export const HOUR_MS = 60 * 60 * 1000

/**
 * The tag a short-lived user Worker uploaded at `at` carries: its hour, so a sweep deletes whole
 * hours that ended long after any run in them did.
 */
export const ephemeralTag = (at: number) => `${EPHEMERAL}-${Math.floor(at / HOUR_MS)}`

/** The dispatch namespace's scripts API: its `result`, or a failure with Cloudflare's errors. */
const namespaceApi = async (env: DeployEnv, path: string, init: RequestInit, what: string) => {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${env.CLOUDFLARE_NAMESPACE_TOKEN}`)
  return cloudflareResult(
    await fetch(
      `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/dispatch/namespaces/${env.DISPATCH_NAMESPACE}/scripts${path}`,
      { ...init, headers },
    ),
    what,
  )
}

/** A user Worker as the namespace lists it. */
export interface ListedWorker {
  readonly name: string
  /** When it was last uploaded, in epoch milliseconds, or NaN when Cloudflare didn't say. */
  readonly uploadedAt: number
}

interface ListedEntry {
  readonly id?: unknown
  readonly modified_on?: unknown
  readonly script?: ListedEntry
}

/**
 * The namespace's user Workers, or those carrying `tag`. The API reference nests each entry's name
 * under `script`, while the namespace answers with it at the top, so either is read. The listing
 * is one page: the API takes no pagination.
 */
export const listUserWorkers = async (
  env: DeployEnv,
  tag?: string,
): Promise<ReadonlyArray<ListedWorker>> => {
  const listed = await namespaceApi(
    env,
    tag === undefined ? '' : `?tags=${encodeURIComponent(`${tag}:yes`)}`,
    { method: 'GET' },
    'Listing user Workers',
  )
  return (Array.isArray(listed) ? (listed as ReadonlyArray<ListedEntry>) : []).flatMap((entry) => {
    const { id, modified_on: modified } = { ...entry.script, ...entry }
    return typeof id === 'string' ? [{ name: id, uploadedAt: Date.parse(String(modified)) }] : []
  })
}

/** The names of the user Workers uploaded under this runtime, by the tag each carries. */
export const uploadedUnderRuntime = async (env: DeployEnv) =>
  new Set((await listUserWorkers(env, RUNTIME_TAG)).map(({ name }) => name))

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

/** Delete user Worker `name` from the namespace. */
export const deleteUserWorker = (env: DeployEnv, name: string) =>
  namespaceApi(env, `/${name}`, { method: 'DELETE' }, `Deleting ${name}`)

/** Delete every user Worker of workflow `workflowId`, under any runtime. */
export const deleteWorkflowWorkers = (env: DeployEnv, workflowId: string) =>
  namespaceApi(
    env,
    `?tags=${encodeURIComponent(`${workflowTag(workflowId)}:yes`)}`,
    { method: 'DELETE' },
    `Deleting workflow ${workflowId}'s user Workers`,
  )

export const MINUTE_MS = 60 * 1000
/**
 * How long a replaced revision's user Worker stays, so its runs in flight finish: past the
 * longest a run takes, to the minute.
 */
export const RETIRE_GRACE_MS = 5 * MINUTE_MS
/** What a replaced revision's user Worker's tag starts with, before the minute it was replaced. */
const RETIRED = 'retired'

/** The tag a user Worker replaced at `at` carries: its minute, so the cron trigger deletes whole minutes. */
const retiredTag = (at: number) => `${RETIRED}-${Math.floor(at / MINUTE_MS)}`

/**
 * Mark replaced `revision`'s user Worker under this runtime for deletion once `RETIRE_GRACE_MS`
 * passed after `now`, by a tag carrying the minute. One the namespace lacks needs nothing.
 */
export const retireLater = async (env: DeployEnv, revision: DispatchedRevision, now: number) => {
  const name = scriptName(revision)
  await namespaceApi(
    env,
    `/${name}/tags`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([...revisionTags(revision), retiredTag(now)]),
    },
    `Tagging ${name} for deletion`,
  ).catch((error: unknown) => {
    if (!String(error).includes('HTTP 404')) throw error
  })
}

/**
 * Delete the user Workers replaced in the minute that ended `RETIRE_GRACE_MS` before `now`. The
 * cron trigger calls it every minute; a minute it misses is left to the hourly sweep.
 */
export const sweepRetired = (env: DeployEnv, now: number) =>
  namespaceApi(
    env,
    `?tags=${encodeURIComponent(`${retiredTag(now - RETIRE_GRACE_MS - MINUTE_MS)}:yes`)}`,
    { method: 'DELETE' },
    'Deleting replaced user Workers',
  )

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
