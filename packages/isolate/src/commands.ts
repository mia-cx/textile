// The application commands a workflow declares in its Client's `commands` option: checked as it is
// published, and kept registered with Discord while it is enabled. Storage lists what workflows
// registered, so only differences reach Discord, and nothing else is ever removed. Workers-safe.
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { ValidationError } from '@textile/core'
import {
  BodyValidators,
  type DiscordRequest,
  type DiscordRest,
  type DiscordRestError,
  validateBody,
} from '@textile/discord-api/relay'
import { outcomeOf } from '@textile/discord-api/remote'
import { commandLabel, type DeclaredCommand, type Storage } from '@textile/storage'
import { Effect } from 'effect'

/** The operation whose body is a list of commands, so its schema checks all of them at once. */
const COMMAND_LIST = 'bulk_set_application_commands'
const PRIMARY_ENTRY_POINT = 4
/**
 * How long enabling waits out Discord's rate limits in all, so that it answers within the two
 * minutes the `textile` command waits. What was registered by then is skipped the next time.
 */
export const COMMANDS_WITHIN_MS = 90_000

type Discord = DiscordRest['Service']

const keyOf = ({ type, name }: DeclaredCommand) => `${type}:${name}`
const labels = (commands: ReadonlyArray<DeclaredCommand>) => commands.map(commandLabel).join(', ')
const invalid = (message: string, issues: ReadonlyArray<string>) =>
  new ValidationError({ message, issues })

/**
 * What the catalog's schema finds wrong in `commands`. An option that fits no kind of option fails
 * once for each kind, so repeats go, and so does "not this kind" where something else is wrong.
 */
const mistakesIn = async (
  commands: ReadonlyArray<unknown>,
  validators: BodyValidators['Service'] | undefined,
) => {
  const checked = Effect.gen(function* () {
    const catalog = yield* OperationCatalog
    const operation = yield* catalog.get(COMMAND_LIST)
    yield* validateBody(operation, commands, yield* catalog.bodySchema(COMMAND_LIST))
  }).pipe(
    Effect.as<ReadonlyArray<string>>([]),
    Effect.catchTag('ValidationError', ({ issues }) => Effect.succeed(issues)),
    Effect.provide(OperationCatalog.layer),
  )
  const issues = await Effect.runPromise(
    validators === undefined
      ? checked
      : checked.pipe(Effect.provideService(BodyValidators, validators)),
  )
  const telling = issues.filter((issue) => !/\.type: must be equal|must match exactly/.test(issue))
  return [...new Set(telling.length > 0 ? telling : issues)].map((issue) =>
    issue.replace(/^body\.(\d+)/, (_, at) => {
      const { name } = (commands[at] ?? {}) as { readonly name?: unknown }
      return typeof name === 'string' ? `commands.${at} (${name})` : `commands.${at}`
    }),
  )
}

/**
 * The commands a revision's clients declare, if Discord would take them, as far as that can be told
 * here. The probe built them with discord.js, but the workflow's own code runs beside the probe and
 * could report anything.
 */
export const checkCommands = async (
  declared: ReadonlyArray<unknown>,
  validators: BodyValidators['Service'] | undefined,
): Promise<ReadonlyArray<DeclaredCommand>> => {
  if (declared.length === 0) return []
  const mistakes = await mistakesIn(declared, validators)
  if (mistakes.length > 0) {
    throw invalid('Discord would refuse the commands the workflow declares.', mistakes)
  }
  const commands = (declared as ReadonlyArray<DeclaredCommand>).map((command) => ({
    ...command,
    type: command.type ?? 1,
  }))
  const entry = commands.find(({ type }) => type === PRIMARY_ENTRY_POINT)
  if (entry !== undefined) {
    throw invalid(
      `A workflow can't declare ${entry.name}, a PRIMARY_ENTRY_POINT command: an application has only one, which Discord makes as Activities are enabled.`,
      ['source: leave it out of commands, and edit it from a script.'],
    )
  }
  const twice = commands.filter(
    (command, at) => commands.findIndex((other) => keyOf(other) === keyOf(command)) < at,
  )
  if (twice.length > 0) {
    throw invalid(`The workflow declares ${labels(twice)} more than once.`, [
      'source: list each command once in commands. Its name and type together identify it.',
    ])
  }
  return commands
}

/** Why Discord didn't do as asked, for the person or agent who asked. */
const whyOf = (error: DiscordRestError) => {
  if (error._tag === 'DiscordRateLimitError') {
    const after = new Date(Date.now() + error.retryAfterMs).toISOString()
    return `${error.message} Try again after ${after}.`
  }
  return [error.message, ...('issues' in error ? error.issues : [])].join(' ')
}

/** Make `request`, waiting out rate limits that end before `until`. */
const ask = async (discord: Discord, request: DiscordRequest, until: number) => {
  for (;;) {
    const outcome = await Effect.runPromise(outcomeOf(discord.request(request)))
    if (outcome.ok || outcome.error._tag !== 'DiscordRateLimitError') return outcome
    const { retryAfterMs } = outcome.error
    if (Date.now() + retryAfterMs > until) return outcome
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs))
  }
}

const routeOf = (botId: string) => `/applications/${botId}/commands` as const

/** One bot's commands on Discord, as `discord` reaches it, for its workflow `name`. */
export const commandsOf = (storage: Storage, discord: Discord, botId: string, name: string) => {
  const until = Date.now() + COMMANDS_WITHIN_MS
  /** What the bot's other enabled workflows declare. */
  const others = async () =>
    (await storage.declaredCommands(botId)).filter(({ workflowName }) => workflowName !== name)

  return {
    /** Refuse `commands` when another enabled workflow declares one of them. */
    refuseTaken: async (commands: ReadonlyArray<DeclaredCommand>) => {
      if (commands.length === 0) return
      const mine = new Set(commands.map(keyOf))
      for (const { workflowName, commands: theirs } of await others()) {
        const taken = theirs.filter((command) => mine.has(keyOf(command)))
        if (taken.length === 0) continue
        throw invalid(
          `Workflow ${name} was not enabled: workflow ${workflowName} is enabled and declares ${labels(taken)} too, and a bot has only one command of each name.`,
          [
            `Take it out of one of them. To move it to ${name}, first enable a revision of ${workflowName} without it, or disable ${workflowName}.`,
          ],
        )
      }
    },

    /**
     * Register those of `commands` that differ from what the workflow registered last, each by name
     * and type, up to the first that fails. Resolves those Discord took, and the failure.
     */
    register: async (commands: ReadonlyArray<DeclaredCommand>) => {
      const taken: DeclaredCommand[] = []
      if (commands.length === 0) return { taken }
      const registered = new Map(
        (await storage.registeredCommands(botId)).map((each) => [keyOf(each.command), each]),
      )
      for (const command of commands) {
        const before = registered.get(keyOf(command))
        if (
          before?.workflowName === name &&
          JSON.stringify(before.command) === JSON.stringify(command)
        ) {
          continue
        }
        const outcome = await ask(
          discord,
          { method: 'POST', route: routeOf(botId), body: command, operationFamily: 'application' },
          until,
        )
        if (!outcome.ok) {
          return {
            taken,
            failed: `Discord didn't register ${commandLabel(command)}. ${whyOf(outcome.error)}`,
          }
        }
        const { id } = outcome.value as { readonly id: string }
        await storage.storeRegisteredCommand(botId, { workflowName: name, id, command })
        taken.push(command)
      }
      return { taken }
    },

    /**
     * Remove what the workflow registered and `kept` doesn't name. One that another enabled
     * workflow declares becomes that one's instead. Resolves why any is left, or undefined.
     */
    withdraw: async (kept: ReadonlyArray<DeclaredCommand>) => {
      const keep = new Set(kept.map(keyOf))
      const dropped = (await storage.registeredCommands(botId)).filter(
        ({ workflowName, command }) => workflowName === name && !keep.has(keyOf(command)),
      )
      if (dropped.length === 0) return undefined
      const owners = new Map(
        (await others()).flatMap(({ workflowName, commands }) =>
          commands.map((command) => [keyOf(command), workflowName] as const),
        ),
      )
      for (const [at, registered] of dropped.entries()) {
        const { id, command } = registered
        const owner = owners.get(keyOf(command))
        if (owner !== undefined) {
          await storage.storeRegisteredCommand(botId, { ...registered, workflowName: owner })
          continue
        }
        const outcome = await ask(
          discord,
          {
            method: 'DELETE',
            route: `${routeOf(botId)}/${id}`,
            operationFamily: 'application',
          },
          until,
        )
        // Someone else removed it already.
        const gone =
          !outcome.ok &&
          outcome.error._tag === 'DiscordApiError' &&
          outcome.error.httpStatus === 404
        if (!outcome.ok && !gone) {
          const left = dropped.slice(at).map((each) => each.command)
          return `Discord still shows ${labels(left)}, which it didn't remove. ${whyOf(outcome.error)}`
        }
        await storage.deleteRegisteredCommand(botId, id)
      }
      return undefined
    },
  }
}
