import { OperationCatalog } from '@mia-cx/discord-catalog'
import { McpRequestContext, ValidationError } from '@textile/core'
import { DiscordRest } from '@textile/discord-api/relay'
import { Context, Effect } from 'effect'
import { type Denial, makeBroker } from './broker.ts'
import { prepareScript, ScriptBuildError } from './bundle.ts'
import { DENIALS_REPORTED, type Dispatch } from './dispatch.ts'
import { fetchPublic } from './egress.ts'
import { type IsolateHost, makeRunQueue } from './isolate-host.ts'
import { defineScriptRun } from './script-tool.ts'

export { GrantsInput, resolveGrants } from './script-tool.ts'

/** Scripts one host may have running on the dispatch Worker: HTTP requests, not processes. */
const DISPATCHED_AT_ONCE = 64

/**
 * The dispatch Worker, when this host runs scripts there as user Workers instead of in workerd.
 * Without it, scripts run in `ScriptRunner`.
 */
export class ScriptDispatch extends Context.Service<ScriptDispatch, Pick<Dispatch, 'script'>>()(
  'isolate/ScriptDispatch',
) {}

/** Scripts on `dispatch`, one bot's at a time, as `ScriptRunner` runs them. */
export const dispatchedScripts = (
  dispatch: Pick<Dispatch, 'script'>,
): ScriptDispatch['Service'] => {
  const queue = makeRunQueue(DISPATCHED_AT_ONCE)
  return {
    script: (script, signal) =>
      queue.run({ botId: script.botId, queue: script.botId, signal }, () =>
        dispatch.script(script, signal),
      ),
  }
}

/** The process-wide isolate host. It outlives each request; the token it never sees does not. */
export class ScriptRunner extends Context.Service<ScriptRunner, IsolateHost>()(
  'isolate/ScriptRunner',
) {}

/** Compile in this process; a source esbuild can't read is the agent's to fix. */
const prepare = (source: string) =>
  Effect.promise(() => prepareScript(source)).pipe(
    Effect.catchDefect((error) =>
      error instanceof ScriptBuildError
        ? Effect.fail(new ValidationError({ message: error.message, issues: error.issues }))
        : Effect.die(error),
    ),
  )

/**
 * `discord_script_run` on a bot host: compiled here, then run on the dispatch Worker when there is
 * one, or in workerd through this host's broker.
 */
export const scriptRun = defineScriptRun(({ source, grants, timeoutMs }) =>
  Effect.gen(function* () {
    const modules = yield* prepare(source)
    const catalog = yield* OperationCatalog
    const rest = yield* DiscordRest
    const runner = yield* ScriptRunner
    const context = yield* McpRequestContext
    const bot = (yield* rest.request({
      method: 'GET',
      route: '/users/@me',
      operationFamily: 'user',
    })) as { readonly id: string }

    const dispatch = yield* Effect.serviceOption(ScriptDispatch)
    if (dispatch._tag === 'Some') {
      const script = modules.find((module) => module.name === 'script.js')?.source ?? ''
      // The broker there acts with the bot's stored token, which agent calls keep current.
      const { outcome, denied } = yield* Effect.promise((signal) =>
        dispatch.value.script(
          { kind: 'script', botId: bot.id, user: bot, script, grants, timeoutMs },
          signal,
        ),
      )
      return { ...outcome, denied }
    }

    const denied: Denial[] = []
    const broker = makeBroker({
      operations: catalog.all,
      grants,
      // DiscordRest takes its abort signal from the request context; the script's is narrower.
      discord: (call, signal) =>
        rest.request(call).pipe(Effect.provideService(McpRequestContext, { ...context, signal })),
      egress: fetchPublic,
      onDenied: (denial) => {
        if (denied.length < DENIALS_REPORTED) denied.push(denial)
      },
    })
    // A failure here is workerd failing to run at all: a defect, not something the agent can fix.
    const outcome = yield* Effect.promise((signal) =>
      runner.run({
        botId: bot.id,
        queue: bot.id,
        botUser: bot,
        modules,
        timeoutMs,
        broker,
        signal,
      }),
    )
    return { ...outcome, denied }
  }),
)
