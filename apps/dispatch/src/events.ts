/**
 * Workflows' Gateway events, which bot hosts post here in each line's order, and their schedule
 * ticks, which this Worker's cron trigger fires. See apps/docs/research/workers-for-platforms.md.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  causeOf,
  claimDue,
  type DeployedRevision,
  type DispatchedRevision,
  type DispatchedRun,
  DUE_PER_SYNC,
  dueTicks,
  EVENT_TIMEOUT_MS,
  type ForwardedInteraction,
  INTERACTION_ADMISSION_MS,
  NOT_ENABLED,
  type RetiredWorkers,
  scheduledCall,
} from '@textile/isolate/cloud'
import type { DueSchedule, EnabledRevision, ScheduledWorkflow, Storage } from '@textile/storage'
import {
  CloudflareError,
  deleteUserWorker,
  deleteWorkflowWorkers,
  HOUR_MS,
  listUserWorkers,
  REVISION_PREFIX,
  retireLater,
  scriptName,
  uploadedUnderRuntime,
} from './deploy.ts'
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
import { checkRevision, RevisionRefused } from './terms.ts'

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

type Person = { readonly id: string } | undefined

/** Who sent the message or used the interaction an event carries, or undefined for other events. */
const personOf = ({ input }: DispatchedRun): string | undefined => {
  if (!('event' in input)) return undefined
  const { t, d } = input.event
  if (t === 'MESSAGE_CREATE') return (d.author as Person)?.id
  if (t !== 'INTERACTION_CREATE') return undefined
  // In a server Discord names the member, and elsewhere the user.
  return ((d.member as { readonly user?: Person } | undefined)?.user ?? (d.user as Person))?.id
}

/** The revision storage lists as `posted`'s workflow's enabled one, or undefined. */
const enabledRevision = async (storage: Storage, posted: DispatchedRevision) =>
  (await storage.enabledRevisions(posted.botId)).find(
    (enabled) => enabled.workflowId === posted.workflowId && enabled.revision === posted.revision,
  )

/**
 * Run one event or tick a bot host posted, and answer once it ended. It runs only the revision
 * storage lists as its workflow's enabled one, with the grants and secrets it was sealed with: a
 * stale or mistaken request runs nothing, records nothing, and answers 409, so the bot host can
 * post the event again for the revision that runs now.
 */
export const dispatched = async (
  env: Env,
  ctx: ExecutionContext,
  posted: DispatchedRun,
): Promise<Response> => {
  const storage = await storageOf(env)
  const revision = await enabledRevision(storage, posted)
  return revision === undefined
    ? Response.json({ error: 'not_enabled' }, { status: NOT_ENABLED })
    : runRevision(env, ctx, storage, revision, posted)
}

/** Run the revision `stored` on what `posted` carries, and answer once it ended. */
const runRevision = async (
  env: Env,
  ctx: ExecutionContext,
  storage: Storage,
  stored: EnabledRevision,
  posted: DispatchedRun,
): Promise<Response> => {
  const revision = await checkRevision(env, stored)
  const interaction = interactionOf(posted)
  const personId = personOf(posted)
  const runId = crypto.randomUUID()
  const record = recorder(ctx, storage, botOf(env, posted.botId), revision, {
    runId,
    event: causeOf(posted.input),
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
      ...(personId === undefined ? {} : { personId }),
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
 * Upload a revision a bot host is about to enable, so it enables only a revision that uploaded,
 * and its first run doesn't wait for it. An upload alone runs nothing, as `dispatched` runs only
 * an enabled revision. A failed upload answers 502 with why, which the agent is told.
 */
export const deployed = async (env: Env, posted: DeployedRevision): Promise<Response> => {
  try {
    await deployFromStorage(env, await storageOf(env), posted)
  } catch (error) {
    return failed(error)
  }
  return new Response(null, { status: 204 })
}

/**
 * A 502 a bot host reads and passes on to the agent: why the revision may not run, or Cloudflare's
 * own refusal as it gave it, with no token in it, and anything else only as a failure, logged here
 * in full.
 */
const failed = (error: unknown) => {
  if (error instanceof CloudflareError || error instanceof RevisionRefused) {
    return new Response(error.message, { status: 502 })
  }
  log(`A deploy failed: ${String(error)}`)
  return new Response('The upload failed. Try again later.', { status: 502 })
}

/**
 * Delete the user Workers of a workflow a bot host just deleted or disabled, at once, or mark a
 * revision it just replaced for deletion after `RETIRE_GRACE_MS`. Nothing goes while storage
 * lists it as running again. A failure answers 502 with why; the hourly sweep deletes them then.
 */
export const retired = async (
  env: Env,
  { botId, workflowId, revision }: RetiredWorkers,
): Promise<Response> => {
  try {
    const running = (await (await storageOf(env)).enabledRevisions(botId)).find(
      (enabled) => enabled.workflowId === workflowId,
    )
    if (revision === undefined) {
      if (running === undefined) await deleteWorkflowWorkers(env, workflowId)
    } else if (running?.revision !== revision) {
      await retireLater(env, { botId, workflowId, revision }, Date.now())
    }
  } catch (error) {
    return failed(error)
  }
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

/** The most user Workers one sweep deletes, within a Worker's subrequests; the next sweeps go on. */
const DELETIONS_PER_SWEEP = 25

/**
 * Delete each revision's user Worker that no enabled revision runs under this runtime: a deleted
 * or disabled workflow's, an earlier revision's, and every one from an earlier runtime. One
 * uploaded within the hour before `now` stays, so a sweep never races an enable or an upload in
 * flight, and so does one the listing gives no upload time for. Enabling a revision again uploads
 * it, as its first run would. The cron trigger calls it once an hour.
 */
export const sweepUserWorkers = async (env: Env, now: number) => {
  const listed = await listUserWorkers(env)
  // Read after the listing, as close to the deletions as it gets, so a revision enabled while the
  // listing ran keeps its Worker.
  const enabled = await (await storageOf(env)).enabledRevisions()
  const running = new Set(enabled.map(scriptName))
  const stale = listed
    .filter(
      ({ name, uploadedAt }) =>
        name.startsWith(REVISION_PREFIX) && !running.has(name) && now - uploadedAt >= HOUR_MS,
    )
    .sort((a, b) => a.name.localeCompare(b.name))
  if (stale.length === 0) return
  // Each hour's batch starts where the last hour's ended, in name order, as Cloudflare lists in
  // no documented order, so Workers whose deletion keeps failing can't take every slot.
  const start = (Math.floor(now / HOUR_MS) * DELETIONS_PER_SWEEP) % stale.length
  await Promise.all(
    [...stale, ...stale]
      .slice(start, start + Math.min(DELETIONS_PER_SWEEP, stale.length))
      .map(({ name }) =>
        deleteUserWorker(env, name).catch((error: unknown) =>
          log(`${name} was not deleted; the next sweep will: ${String(error)}`),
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
  const ticks = dueTicks(workflow.schedules, cursor, now)
  // Read before the ticks are claimed, so while it can't be, they stay due for the next minute.
  const user =
    ticks.length === 0 ? undefined : await botOf(env, workflow.botId).user(workflow.botId)
  // A compare-and-set: only one caller moves a cursor past a tick, so each tick runs at most once,
  // and only while `revision` runs. The ticks are its own from here, whatever is enabled next.
  if (!(await storage.advanceScheduleCursor(workflow, cursor, now))) return
  for (const tick of ticks) {
    await runRevision(env, ctx, storage, revision, {
      botId: revision.botId,
      workflowId: revision.workflowId,
      revision: revision.revision,
      user,
      input: { tick },
      receivedAt: now.getTime(),
    })
  }
}

/** Fire one due call `schedule` makes, if this call claims it, as a run of `revision`. */
const fireScheduled = async (
  env: Env,
  ctx: ExecutionContext,
  storage: Storage,
  schedule: DueSchedule,
  revision: EnabledRevision,
  now: Date,
) => {
  // Read before the firing is claimed, as `fireWorkflow` reads it.
  const user = await botOf(env, schedule.botId).user(schedule.botId)
  // A compare-and-set, as the cursor's: only one caller takes a firing, so it runs at most once.
  if (!(await claimDue(storage, schedule, now))) return
  await runRevision(env, ctx, storage, revision, {
    botId: revision.botId,
    workflowId: revision.workflowId,
    revision: revision.revision,
    user,
    input: { scheduled: scheduledCall(schedule) },
    receivedAt: now.getTime(),
  })
}

/**
 * Fire every bot's due schedule ticks and scheduled calls, once a minute from the cron trigger,
 * while `FIRE_SCHEDULES` is `on`. A tick that fell due while nothing fired catches up once, late,
 * as on bot hosts. They run whether or not the bot's Gateway connection is up, since they never
 * need it.
 */
export const fireSchedules = async (env: Env, ctx: ExecutionContext, now = new Date()) => {
  if (env.FIRE_SCHEDULES !== 'on') return
  const storage = await storageOf(env)
  const [scheduled, due, enabled] = await Promise.all([
    storage.scheduledWorkflows(),
    storage.dueSchedules(now, DUE_PER_SYNC),
    storage.enabledRevisions(),
  ])
  const key = ({ workflowId, revision }: Pick<EnabledRevision, 'workflowId' | 'revision'>) =>
    `${workflowId}:${revision}`
  const revisions = new Map(enabled.map((revision) => [key(revision), revision]))
  const firing = <A extends Pick<EnabledRevision, 'workflowId' | 'revision'>>(
    items: ReadonlyArray<A>,
    fire: (item: A, revision: EnabledRevision) => Promise<void>,
  ) =>
    items.map(async (item) => {
      const revision = revisions.get(key(item))
      if (revision === undefined) return
      try {
        await fire(item, revision)
      } catch (error) {
        log(`${labelOf(revision)} missed its schedule: ${String(error)}`)
      }
    })
  await Promise.all([
    ...firing(scheduled, (workflow, revision) =>
      fireWorkflow(env, ctx, storage, workflow, revision, now),
    ),
    ...firing(due, (schedule, revision) =>
      fireScheduled(env, ctx, storage, schedule, revision, now),
    ),
  ])
}
