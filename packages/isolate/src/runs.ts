// What a run reports and what its record keeps. Workers-safe, for the dispatch Worker too.
import type { ScriptOutcome, WorkflowTrigger } from './isolate-host.ts'

/**
 * What a run was for, as its logs and record name it: the Gateway event, `schedule <cron>` for a
 * tick, or `schedule <export>` for work the workflow scheduled.
 */
export const causeOf = (trigger: WorkflowTrigger): string => {
  if ('event' in trigger) return trigger.event.t
  return `schedule ${'tick' in trigger ? trigger.tick.cron : trigger.scheduled.handler}`
}

/**
 * How long after its shard received it an interaction may still start and be answered in time.
 * Bot hosts stop forwarding one past it too.
 */
export const INTERACTION_ADMISSION_MS = 2_000
/** How long one workflow may take over one event or schedule tick. */
export const EVENT_TIMEOUT_MS = 30_000

/** How many records each workflow keeps at most. */
export const RUNS_KEPT = 1000
/** A run's console output, and its error, are each stored up to this many characters. */
const RUN_LOG_LIMIT_CHARS = 16 * 1024

/**
 * The outcome the runtime's entry module reported, or a crash when it is malformed. Agent code
 * shares the isolate with the entry module, so it can bend what the entry reports, as by giving
 * arrays a toJSON. Only a well-formed outcome is believed.
 */
export const reportedOutcome = (parsed: unknown): ScriptOutcome => {
  const { outcome, logs, error } = (parsed ?? {}) as Record<string, unknown>
  const { name, message } = (error ?? {}) as Record<string, unknown>
  const wellFormedLogs = Array.isArray(logs) && logs.every((line) => typeof line === 'string')
  if (
    wellFormedLogs &&
    (outcome === 'completed' ||
      (outcome === 'threw' && typeof name === 'string' && typeof message === 'string'))
  ) {
    return parsed as ScriptOutcome
  }
  return { outcome: 'crashed', message: 'The script reported a malformed result.' }
}

/** Why a run that didn't complete failed, as its record and the operator's log say it. */
export const failure = (outcome: Exclude<ScriptOutcome, { outcome: 'completed' }>): string => {
  switch (outcome.outcome) {
    case 'threw':
      return `${outcome.error.name}: ${outcome.error.message}`
    case 'timed_out':
      return `it ran past ${outcome.timeoutMs} ms`
    case 'crashed':
      return outcome.message
  }
}

const REDACTED = '[redacted]'

/**
 * Replaces each of `hidden` in `text`, as it stands when called, so values a run unseals later
 * are redacted too. A workflow can log the interaction it handles, token included, and Discord's
 * errors can quote a request's path. Errors and KV failures carry a value verbatim, and the
 * isolate redacts its console output before formatting it, so a literal search suffices: one
 * linear replaceAll per value, a run's tokens and at most `MAX_SECRETS` secrets. Each value is
 * searched as written and JSON-escaped, since a thrown error or a KV failure can carry it inside
 * JSON diagnostic context, as the isolate's own console redaction does.
 */
export const redactor =
  (hidden: ReadonlyArray<string>) =>
  (text: string): string =>
    // Longest first, so a value inside another never leaves the rest of the longer one showing.
    [...hidden]
      .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
      .sort((a, b) => b.length - a.length)
      .reduce((redacted, value) => redacted.replaceAll(value, REDACTED), text)

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** `text` as storage can keep it: it refuses NUL and lone surrogates, which JavaScript allows. */
export const storable = (text: string): string =>
  text.replaceAll('\0', '�').replace(LONE_SURROGATE, '�')

/** A run's error, cut to what a record keeps. Its listener can throw any message. */
export const clippedError = (text: string): string =>
  text.length > RUN_LOG_LIMIT_CHARS ? `${text.slice(0, RUN_LOG_LIMIT_CHARS)} [truncated]` : text

/** A run's console lines, cut to what a record keeps. */
export const storedLogs = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const kept: string[] = []
  let chars = 0
  for (const line of lines) {
    chars += line.length
    if (chars > RUN_LOG_LIMIT_CHARS) return [...kept, '[logs truncated]']
    kept.push(line)
  }
  return kept
}
