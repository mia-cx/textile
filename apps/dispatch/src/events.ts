/**
 * Workflows' Gateway events, which bot hosts post here in each line's order, and their schedule
 * ticks, which this Worker's cron trigger fires. See apps/docs/research/workers-for-platforms.md.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  type DispatchedRevision,
  type DispatchedRun,
  dueTicks,
  EVENT_TIMEOUT_MS,
  type ForwardedInteraction,
  INTERACTION_ADMISSION_MS,
} from '@textile/isolate/cloud'
import type { EnabledRevision, ScheduledWorkflow, Storage } from '@textile/storage'
import { scriptName, uploadedUnderRuntime } from './deploy.ts'
import {
  botOf,
  deployFromStorage,
  type Env,
  labelOf,
  log,
  recorder,
  recordOutcome,
  run,
  storageOf,
  TooLate,
  UNCANCELLED,
} from './run.ts'

const digest = (text: string) => createHash('sha256').update(text).digest()

/** Whether a bot host sent this, by `DISPATCH_SECRET`, as the storage Worker checks its own. */
export const fromBotHost = (request: Request, { DISPATCH_SECRET: secret }: Env) =>
  secret !== undefined &&
  secret !== '' &&
  timingSafeEqual(digest(request.headers.get('Authorization') ?? ''), digest(`Bearer ${secret}`))

/** The interaction an event carries, whose token answers it, or undefined for other events. */
const interactionOf = (run: DispatchedRun): ForwardedInteraction | undefined => {
  if (!('event' in run.input) || run.input.event.t !== 'INTERACTION_CREATE') return undefined
  const { id, application_id: applicationId, token } = run.input.event.d
  return { id: String(id), applicationId: String(applicationId), token: String(token) }
}

/** The revision storage lists as `posted`'s workflow's enabled one, or undefined. */
const enabledRevision = async (storage: Storage, posted: DispatchedRevision) =>
  (await storage.enabledRevisions(posted.botId)).find(
    (enabled) => enabled.workflowId === posted.workflowId && enabled.revision === posted.revision,
  )

const NOT_ENABLED = () => Response.json({ error: 'not_enabled' }, { status: 409 })

/**
 * Run one event or tick a bot host posted, and answer once it ended. It runs only the revision
 * storage lists as its workflow's enabled one, which the run's grants and secrets come from: a
 * stale or mistaken request runs nothing, records nothing, and answers 409.
 */
export const dispatched = async (
  env: Env,
  ctx: ExecutionContext,
  posted: DispatchedRun,
): Promise<Response> => {
  const storage = await storageOf(env)
  const revision = await enabledRevision(storage, posted)
  if (revision === undefined) return NOT_ENABLED()
  const interaction = interactionOf(posted)
  const runId = crypto.randomUUID()
  const record = recorder(ctx, storage, botOf(env, posted.botId), revision, {
    runId,
    event: 'event' in posted.input ? posted.input.event.t : `schedule ${posted.input.tick.cron}`,
    receivedAt: new Date(posted.receivedAt),
    hidden: interaction === undefined ? [] : [interaction.token],
  })
  const skipped = () => {
    record('skipped', `It could not start within ${INTERACTION_ADMISSION_MS} ms.`, [])
    return Response.json({ outcome: 'skipped' })
  }
  try {
    const outcome = await run(env, storage, revision, {
      runId,
      input: { user: posted.user, ...posted.input },
      ...(interaction === undefined
        ? {}
        : // Discord drops an interaction not answered within three seconds of the event.
          { interaction, startBy: posted.receivedAt + INTERACTION_ADMISSION_MS }),
      timeoutMs: EVENT_TIMEOUT_MS,
      signal: UNCANCELLED,
    })
    recordOutcome(record, outcome)
    return Response.json({ outcome: outcome.outcome })
  } catch (error) {
    if (error instanceof TooLate) return skipped()
    throw error
  }
}

/**
 * Upload a revision a bot host just enabled, so its first run doesn't wait for it. Only an enabled
 * revision is uploaded, as `dispatched` runs only one.
 */
export const deployed = async (env: Env, posted: DispatchedRevision): Promise<Response> => {
  const storage = await storageOf(env)
  const revision = await enabledRevision(storage, posted)
  if (revision === undefined) return NOT_ENABLED()
  await deployFromStorage(env, storage, revision)
  return new Response(null, { status: 204 })
}

/** The most revisions one cron run uploads, within a Worker's subrequests; the next runs go on. */
const UPLOADS_PER_ROLLOUT = 25

/**
 * Upload each enabled revision that has no user Worker under this runtime, from the cron trigger,
 * so the first run after a release that changes the runtime, an interaction's above all, doesn't
 * wait for its upload. It also catches up a revision whose upload at enable failed.
 */
export const rollOutRuntime = async (env: Env) => {
  const storage = await storageOf(env)
  const [enabled, uploaded] = await Promise.all([
    storage.enabledRevisions(),
    uploadedUnderRuntime(env),
  ])
  const missing = enabled.filter((revision) => !uploaded.has(scriptName(revision)))
  await Promise.all(
    missing
      .slice(0, UPLOADS_PER_ROLLOUT)
      .map((revision) =>
        deployFromStorage(env, storage, revision).catch((error: unknown) =>
          log(`${labelOf(revision)} was not uploaded under this runtime: ${String(error)}`),
        ),
      ),
  )
}

/** Fire `workflow`'s ticks between its cursor and `now`, in order, if this call wins them. */
const fireWorkflow = async (
  env: Env,
  ctx: ExecutionContext,
  storage: Storage,
  workflow: ScheduledWorkflow,
  revision: EnabledRevision,
  now: Date,
) => {
  const { cursor } = workflow
  if (now <= cursor) return
  // A compare-and-set: only one caller moves a cursor past a tick, so each tick runs at most once.
  if (!(await storage.advanceScheduleCursor(workflow, cursor, now))) return
  const ticks = dueTicks(workflow.schedules, cursor, now)
  if (ticks.length === 0) return
  const user = await botOf(env, workflow.botId).user(workflow.botId)
  for (const tick of ticks) {
    await dispatched(env, ctx, {
      botId: revision.botId,
      workflowId: revision.workflowId,
      revision: revision.revision,
      user,
      input: { tick },
      receivedAt: now.getTime(),
    })
  }
}

/**
 * Fire every bot's due schedule ticks, once a minute from the cron trigger, while
 * `FIRE_SCHEDULES` is `on`. A tick that fell due while nothing fired catches up once, late, as on
 * bot hosts. Ticks run whether or not the bot's Gateway connection is up, since they never need
 * it.
 */
export const fireSchedules = async (env: Env, ctx: ExecutionContext, now = new Date()) => {
  if (env.FIRE_SCHEDULES !== 'on') return
  const storage = await storageOf(env)
  const scheduled = await storage.scheduledWorkflows()
  const revisions = new Map(
    (await storage.enabledRevisions()).map((revision) => [
      `${revision.botId}:${revision.name}:${revision.revision}`,
      revision,
    ]),
  )
  await Promise.all(
    scheduled.map(async (workflow) => {
      const revision = revisions.get(`${workflow.botId}:${workflow.name}:${workflow.revision}`)
      if (revision === undefined) return
      try {
        await fireWorkflow(env, ctx, storage, workflow, revision, now)
      } catch (error) {
        log(`${labelOf(revision)} missed its schedule: ${String(error)}`)
      }
    }),
  )
}
