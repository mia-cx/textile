/**
 * One-off agent code, which bot hosts post to `/scripts`: `discord_script_run`'s scripts, and the
 * probe publishing loads a workflow in to learn what it listens for. Each runs once in a user
 * Worker of its own, uploaded for the run and deleted after it, so bot hosts run none of it.
 */
import {
  type DispatchedScript,
  SCRIPT_TIMEOUT_LIMIT_MS,
  type ScriptOutcome,
  type ScriptResult,
} from '@textile/isolate/cloud'
import { deleteEphemeral, deployEphemeral, sweepEphemeral } from './deploy.ts'
import { botOf, type Env, invoke, log, UNCANCELLED } from './run.ts'

/** No grants: a probe calls nothing, and the broker refuses whatever it tries. */
const NONE = { operations: [], families: [], hosts: [] }

/** Run one script or probe a bot host posted, and answer with how it ended. */
export const scripted = async (
  env: Env,
  ctx: ExecutionContext,
  posted: DispatchedScript,
): Promise<Response> => {
  const runId = crypto.randomUUID()
  const name = `${posted.kind}-${runId.replaceAll('-', '')}`
  const answer = (outcome: ScriptOutcome, denied: ScriptResult['denied'] = []) =>
    Response.json({ outcome, denied } satisfies ScriptResult)
  try {
    await deployEphemeral(env, name, posted.botId, posted.script)
  } catch (error) {
    log(`${name} for bot ${posted.botId} was not uploaded: ${String(error)}`)
    return answer({ outcome: 'crashed', message: 'It could not be started. Try again later.' })
  }
  try {
    const probe = posted.kind === 'probe'
    const outcome = await invoke(env, {
      name,
      outbound: {
        runId,
        botId: posted.botId,
        workflowId: '',
        grants: probe ? NONE : posted.grants,
        secrets: [],
        mode: posted.kind,
        ...(posted.tokenMark === undefined ? {} : { tokenMark: posted.tokenMark }),
      },
      input: probe ? { user: posted.user, probe: true } : { user: posted.user },
      timeoutMs: Math.min(posted.timeoutMs, SCRIPT_TIMEOUT_LIMIT_MS),
      signal: UNCANCELLED,
    })
    return answer(outcome, probe ? [] : await botOf(env, posted.botId).denials(posted.botId, runId))
  } finally {
    ctx.waitUntil(
      deleteEphemeral(env, name).catch((error: unknown) =>
        log(`${name} was not deleted; the hourly sweep will: ${String(error)}`),
      ),
    )
  }
}

/**
 * Delete, once an hour, every short-lived user Worker a run left behind, as when this Worker
 * stopped before deleting it.
 */
export const sweepScripts = async (env: Env, now = Date.now()) => {
  if (new Date(now).getUTCMinutes() !== 0) return
  await sweepEphemeral(env, now).catch((error: unknown) => log(String(error)))
}
