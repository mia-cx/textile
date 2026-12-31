import type { DueSchedule, ScheduledWorkflow, Storage } from '@textile/storage'
import type { ScheduleStore } from './broker.ts'
import { checkScheduleFloor, nextFiring, parseCron } from './cron.ts'
import type { ScheduledCall, ScheduleTick } from './isolate-host.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/** Schedules a bot's workflows may have pending at once. */
export const MAX_PENDING_SCHEDULES = 1000
/** What one schedule's payload may take, as JSON. */
export const SCHEDULE_PAYLOAD_LIMIT_BYTES = 8 * 1024
/**
 * How far ahead a schedule, one-off or cron, may first fire, which catches a timestamp passed as
 * a duration.
 */
const MAX_SCHEDULE_AHEAD_DAYS = 366
export const MAX_SCHEDULE_AHEAD_MS = MAX_SCHEDULE_AHEAD_DAYS * DAY_MS
/** Due schedules one sync fires at most; the rest fire on the next, a minute later. */
export const DUE_PER_SYNC = 500
/** An export's name, as `schedule()` finds it among the workflow's exports. */
const HANDLER = /^[A-Za-z_$][\w$]{0,127}$/
/** A duration: a whole number of seconds, minutes, hours, or days, as in `90s` or `2h`. */
const DURATION = /^(\d+)\s*([smhd])$/
const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1000,
  m: 60_000,
  h: 60 * 60_000,
  d: DAY_MS,
}

type Refusal = { readonly refusal: string }

/** A duration in milliseconds, or undefined when `when` isn't one. */
const delayOf = (when: unknown) => {
  if (typeof when === 'number') return when
  const [, amount, unit = ''] = (typeof when === 'string' && DURATION.exec(when.trim())) || []
  return amount === undefined ? undefined : Number(amount) * (UNIT_MS[unit] ?? 0)
}

/**
 * When work scheduled at `now` first fires, and the cron it repeats on, from `schedule()`'s
 * `when` as the runtime sends it: a cron string, a duration (milliseconds, or a string like
 * `10m`), or a `Date` as `{ at }`, its epoch milliseconds. A time already past fires on the
 * next minute's sync.
 */
export const firstFiring = (
  when: unknown,
  now: number,
): { readonly cron: string | null; readonly dueAt: Date } | Refusal => {
  const delay = delayOf(when)
  if (delay === undefined && typeof when === 'string') {
    const schedule = parseCron(when)
    if ('reason' in schedule) return { refusal: `Cron "${when}" is not valid: ${schedule.reason}` }
    const floor = checkScheduleFloor(schedule)
    if (floor !== undefined) return { refusal: `Cron "${when}": ${floor.reason}` }
    const dueAt = nextFiring(schedule, new Date(now))
    if (dueAt === undefined || dueAt.getTime() - now > MAX_SCHEDULE_AHEAD_MS) {
      return {
        refusal: `Cron "${when}" doesn't fire within ${MAX_SCHEDULE_AHEAD_DAYS} days, the furthest ahead a schedule may first fire.`,
      }
    }
    return { cron: when, dueAt }
  }
  const at = delay === undefined ? (when as { at?: unknown } | null)?.at : now + delay
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    return {
      refusal:
        "schedule()'s `when` is a cron string like '0 9 * * *', a duration like '10m' or 600000 (milliseconds), or a valid Date.",
    }
  }
  if (at - now > MAX_SCHEDULE_AHEAD_MS) {
    return {
      refusal: `A schedule first fires at most ${MAX_SCHEDULE_AHEAD_DAYS} days ahead. A number is a duration in milliseconds, not a timestamp: pass a Date for a point in time.`,
    }
  }
  // A past time is due now, so its age never puts it ahead of the bot's other work.
  return { cron: null, dueAt: new Date(Math.max(at, now)) }
}

/**
 * Workflow `workflowId`'s schedules in `storage`, as its runs add and cancel them, dated by
 * `now`. It refuses an invalid `when` or handler name, a payload over
 * `SCHEDULE_PAYLOAD_LIMIT_BYTES`, and a bot with `MAX_PENDING_SCHEDULES` pending.
 */
export const storedSchedules = (
  storage: Storage,
  workflowId: string,
  now: () => number = Date.now,
): ScheduleStore => ({
  add: async (when, handler, payload) => {
    if (!HANDLER.test(handler)) return { refusal: `${handler} is not the name of an export.` }
    const bytes = new TextEncoder().encode(payload).length
    if (bytes > SCHEDULE_PAYLOAD_LIMIT_BYTES) {
      return {
        refusal: `The payload takes ${bytes} bytes as JSON, over the ${SCHEDULE_PAYLOAD_LIMIT_BYTES}-byte limit. Store the data with kv, and schedule its key.`,
      }
    }
    const first = firstFiring(when, now())
    if ('refusal' in first) return first
    const id = await storage.addSchedule(
      { workflowId, handler, payload, ...first },
      MAX_PENDING_SCHEDULES,
    )
    return id === undefined
      ? {
          refusal: `The bot has ${MAX_PENDING_SCHEDULES} schedules pending, its limit. Cancel some with unschedule(), or wait for them to fire.`,
        }
      : { id }
  },
  cancel: (id) => storage.cancelSchedule(workflowId, id),
})

/**
 * Take `schedule` to fire at `now`, if no one else has: a one-off is done, and a repeating one
 * moves to its next firing after `now`, so one missed while nothing fired runs once, late.
 */
export const claimDue = (storage: Storage, schedule: DueSchedule, now: Date) => {
  const cron = schedule.cron === null ? undefined : parseCron(schedule.cron)
  const next = cron === undefined || 'reason' in cron ? undefined : nextFiring(cron, now)
  return storage.claimSchedule(schedule, next ?? null)
}

/** The call a due schedule makes, as the workflow's runtime reads it. */
export const scheduledCall = ({ id, handler, payload, dueAt }: DueSchedule): ScheduledCall => ({
  id,
  handler,
  payload: JSON.parse(payload),
  scheduledAt: dueAt.toISOString(),
})

/** The wall clock and timers the scheduler runs on. The bot host's `Clock` is one. */
export interface SchedulerClock {
  /** Milliseconds since the Unix epoch. */
  readonly date: () => number
  /** Run `callback` after `ms`; the returned function cancels it. */
  readonly schedule: (callback: () => void, ms: number) => () => void
}

export interface SchedulerOptions {
  readonly storage: Storage
  readonly clock: SchedulerClock
  /**
   * The token of a bot that is online to run ticks. An offline bot's ticks wait, and catch up once
   * it is. Read before a tick is claimed and handed to its run, so a bot that goes offline while
   * the claim is stored still runs it.
   */
  readonly tokenOf: (botId: string) => string | undefined
  /** Run one tick of a workflow revision. Called once per tick across every process. */
  readonly fire: (workflow: ScheduledWorkflow, tick: ScheduleTick, token: string) => void
  /** Run one firing of work a workflow scheduled. Called once per firing across every process. */
  readonly call: (schedule: DueSchedule, token: string) => void
  readonly log: (message: string) => void
}

export interface Scheduler {
  /** Fire the schedules of the bots `owns` accepts, from now until `close`. */
  readonly start: (owns: (botId: string) => boolean) => void
  readonly close: () => Promise<void>
}

const MINUTE_MS = 60_000

/**
 * The ticks a workflow owes for the window (`from`, `to`]: each schedule's latest firing in it.
 * Earlier firings in the same window were missed while no process fired the bot's schedules, or
 * the bot was offline, and are skipped, so a schedule catches up once however long it was down.
 */
export const dueTicks = (
  schedules: ReadonlyArray<string>,
  from: Date,
  to: Date,
): ReadonlyArray<ScheduleTick> =>
  schedules
    .flatMap((cron) => {
      const schedule = parseCron(cron)
      // Checked at publish; a parser change could still reject a stored one.
      if ('reason' in schedule) return []
      let latest: Date | undefined
      for (
        let next = nextFiring(schedule, from);
        next !== undefined && next <= to;
        next = nextFiring(schedule, next)
      ) {
        latest = next
      }
      return latest === undefined ? [] : [{ cron, scheduledAt: latest }]
    })
    .sort((a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime())
    .map(({ cron, scheduledAt }) => ({ cron, scheduledAt: scheduledAt.toISOString() }))

/**
 * Fires enabled workflows' cron schedules and the work they scheduled, once each across every bot
 * host. Each minute it takes or renews the schedule lock for every owned bot with schedules that
 * is online here, and gives up the rest, so one process fires each bot's ticks however the hosts
 * disagree about ownership, and the one that can fire them gets the lock. Then it advances each
 * workflow's cursor to now and fires the ticks between, and claims each due scheduled call and
 * fires it, in that order: a crash in between loses a firing rather than firing it twice.
 */
export const makeScheduler = ({
  storage,
  clock,
  tokenOf,
  fire,
  call,
  log,
}: SchedulerOptions): Scheduler => {
  let owns: (botId: string) => boolean = () => false
  let closed = false
  let cancel = () => {}
  /** Bots whose lock this process holds. */
  const locked = new Set<string>()
  /** The sync in flight. Each starts after the last, so locks and cursors move in order. */
  let syncing = Promise.resolve()

  const syncOnce = async () => {
    const now = new Date(clock.date())
    // Only a bot this process can fire for: one that can't must not hold the lock from one that can.
    const firable = ({ botId }: { readonly botId: string }) =>
      owns(botId) && tokenOf(botId) !== undefined
    const workflows = (await storage.scheduledWorkflows()).filter(firable)
    const dueBots = (await storage.dueScheduleBots(now)).filter((botId) => firable({ botId }))
    const bots = new Set([...workflows.map(({ botId }) => botId), ...dueBots])
    for (const botId of locked) {
      if (bots.has(botId)) continue
      locked.delete(botId)
      await storage.unlockSchedules(botId)
    }
    for (const botId of bots) {
      if (await storage.lockSchedules(botId)) locked.add(botId)
      else locked.delete(botId)
    }
    for (const workflow of workflows) {
      const { botId, cursor } = workflow
      // Asked again: it may have stopped being able to fire while the locks were taken.
      const token = tokenOf(botId)
      if (!locked.has(botId) || token === undefined || now <= cursor) continue
      if (!(await storage.advanceScheduleCursor(workflow, cursor, now))) continue
      for (const tick of dueTicks(workflow.schedules, cursor, now)) fire(workflow, tick, token)
    }
    // Read only for the bots this process fires, so another's backlog never fills the batch.
    const firing = dueBots.filter((botId) => locked.has(botId))
    const due = firing.length === 0 ? [] : await storage.dueSchedules(now, DUE_PER_SYNC, firing)
    for (const schedule of due) {
      const token = tokenOf(schedule.botId)
      if (token === undefined) continue
      if (await claimDue(storage, schedule, now)) call(schedule, token)
    }
  }

  /** Sync now, then again at the start of every minute, when cron ticks fall due. */
  const sync = () => {
    syncing = syncOnce()
      .catch((error: unknown) => log(`Firing workflow schedules failed: ${String(error)}`))
      .then(() => {
        if (!closed) cancel = clock.schedule(sync, MINUTE_MS - (clock.date() % MINUTE_MS))
      })
  }

  return {
    start: (accept) => {
      owns = accept
      sync()
    },
    close: async () => {
      closed = true
      cancel()
      await syncing
    },
  }
}
