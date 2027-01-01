// The application commands a workflow declares in its Client's `commands` option: checked as it is
// published, and kept registered with Discord while it is enabled. Storage lists what workflows
// registered: only differences from it reach Discord, and only what it lists is ever removed, once no
// enabled workflow declares it. Workers-safe.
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
import {
  type CommandName,
  commandLabel,
  type DeclaredCommand,
  type RegisteredCommand,
  type Storage,
} from '@textile/storage'
import { Effect } from 'effect'

/** The operation whose body is a list of commands, so its schema checks all of them at once. */
const COMMAND_LIST = 'bulk_set_application_commands'
const PRIMARY_ENTRY_POINT = 4
/**
 * How long a change to a bot's workflows may take, its upload included: after it, no Discord call
 * starts and no revision is switched to. What was registered by then is skipped the next time.
 */
const CHANGE_WITHIN_MS = 80_000
/** How long one Discord call may take, its retries and waits included. */
const CALL_WITHIN_MS = 25_000
/**
 * How long a change may still act on Discord, for the turn it has to fit in. With it, a change also
 * answers within the two minutes the `textile` command waits.
 */
export const CHANGE_ENDS_WITHIN_MS = CHANGE_WITHIN_MS + CALL_WITHIN_MS
export const TOOK_TOO_LONG = `It took longer than ${CHANGE_WITHIN_MS / 1000} seconds, so Textile stopped there.`
/** When Textile tries again to remove what is left. */
export const NEXT_CHANGE =
  "the next time any of the bot's workflows is enabled, disabled, or deleted."
/** How far Textile's clock may be from the one Discord's IDs are made by. */
const CLOCK_SKEW_MS = 5_000
const DISCORD_EPOCH_MS = 1_420_070_400_000
const madeAt = (id: string) => Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS

type Discord = DiscordRest['Service']

const keyOf = ({ type, name }: CommandName) => `${type}:${name}`
const labels = (commands: ReadonlyArray<CommandName>) => commands.map(commandLabel).join(', ')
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
      return typeof name === 'string' ? `commands[${at}] (${name})` : `commands[${at}]`
    }),
  )
}

/**
 * The commands a revision's clients declare, if Discord would take them, as far as that can be told
 * here. The probe built them with discord.js, but the workflow's own code runs beside the probe and
 * could report anything.
 */
export const checkCommands = async (
  validators: BodyValidators['Service'] | undefined,
  declared: ReadonlyArray<unknown> = [],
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

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`)

/** Why Discord didn't do as asked, for the person or agent who asked. */
const whyOf = (error: DiscordRestError) => {
  if (error._tag === 'DiscordRateLimitError') {
    const after = new Date(Date.now() + error.retryAfterMs).toISOString()
    return `${sentence(error.message)} Try again after ${after}.`
  }
  return [error.message, ...('issues' in error ? error.issues : [])].map(sentence).join(' ')
}

/** A command as Discord lists it. */
type Shown = CommandName & { readonly id: string }

/** How a call to Discord ended; `missing` says that Discord has no such command. */
type Answer<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly why: string; readonly missing?: boolean }

/** Make `request` before `until`, waiting out rate limits that end by then. `mark` notes it first. */
const ask = async <Value>(
  discord: Discord,
  request: DiscordRequest,
  until: number,
  mark = async () => {},
): Promise<Answer<Value>> => {
  if (Date.now() <= until) await mark()
  for (;;) {
    if (Date.now() > until) return { ok: false, why: TOOK_TOO_LONG }
    const given = AbortSignal.timeout(CALL_WITHIN_MS)
    // Whoever makes the call, such as the broker, gives it up too: it must never land after this.
    const call = discord.request({ ...request, deadline: Date.now() + CALL_WITHIN_MS })
    const outcome = await Effect.runPromise(outcomeOf(call), { signal: given }).catch((error) => {
      if (!given.aborted) throw error
      return undefined
    })
    if (outcome === undefined) return { ok: false, why: 'Discord took too long to answer.' }
    if (outcome.ok) return { ok: true, value: outcome.value as Value }
    const { error } = outcome
    if (error._tag === 'DiscordRateLimitError' && Date.now() + error.retryAfterMs <= until) {
      await new Promise((resolve) => setTimeout(resolve, error.retryAfterMs))
      continue
    }
    const missing = error._tag === 'DiscordApiError' && error.httpStatus === 404
    return { ok: false, why: whyOf(error), missing }
  }
}

/**
 * One bot's commands on Discord, as `discord` reaches it, during one change to its workflow `name`.
 * Made before anything changes, since it reads what the bot's enabled workflows declare.
 */
export const commandsOf = async (
  storage: Storage,
  discord: Discord,
  botId: string,
  name: string,
  log: (message: string) => void,
) => {
  const until = Date.now() + CHANGE_WITHIN_MS
  const route = `/applications/${botId}/commands` as const
  const operationFamily = 'application'
  const before = await storage.declaredCommands(botId)

  /** Discord's own list of the bot's commands, asked for once, when first needed. */
  const lister = () => {
    let listed: Promise<Answer<ReadonlyArray<Shown>>> | undefined
    return () => (listed ??= ask(discord, { method: 'GET', route, operationFamily }, until))
  }

  /**
   * Which of the commands Discord `shown` are a workflow's, for one `registered` whose state is
   * unknown: the one of its ID, whatever it's called now, and one of its name made during the change
   * that asked for it. Any other of that name is someone else's.
   */
  const ours = (registered: RegisteredCommand, shown: ReadonlyArray<Shown>) =>
    shown.filter((each) => {
      if (each.id === registered.id) return true
      if (keyOf(each) !== keyOf(registered) || registered.askedAt === null) return false
      const after = madeAt(each.id) - registered.askedAt
      return after >= -CLOCK_SKEW_MS && after <= CHANGE_ENDS_WITHIN_MS + CLOCK_SKEW_MS
    })

  /** Remove `registered` from Discord and forget it. Rejects when it may be left. */
  const remove = async (registered: RegisteredCommand, list: ReturnType<typeof lister>) => {
    let ids = [registered.id]
    if (registered.command === null) {
      const listed = await list()
      if (!listed.ok) throw new Error(listed.why)
      ids = ours(registered, listed.value).map(({ id }) => id)
    }
    for (const id of ids) {
      const answer = await ask(
        discord,
        { method: 'DELETE', route: `${route}/${id}`, operationFamily },
        until,
        () => storage.storeRegisteredCommand(botId, { ...registered, command: null }),
      )
      if (!answer.ok && !answer.missing) throw new Error(answer.why)
    }
    await storage.deleteRegisteredCommand(botId, registered)
  }

  return {
    /** What is left of the time a change may take, for its upload. */
    timeLeft: () => AbortSignal.timeout(Math.max(0, until - Date.now())),

    /**
     * Refuse `commands` when another enabled workflow declares one of them, as `declared` lists them,
     * with `issues` told too.
     */
    refuseTaken: (
      commands: ReadonlyArray<DeclaredCommand>,
      declared = before,
      issues: ReadonlyArray<string> = [],
    ) => {
      const mine = new Set(commands.map(keyOf))
      for (const { workflowName, commands: theirs } of declared) {
        const taken = theirs.filter((command) => mine.has(keyOf(command)))
        if (workflowName === name || taken.length === 0) continue
        throw invalid(
          `Workflow ${name} was not enabled: workflow ${workflowName} is enabled and declares ${labels(taken)} too, and a bot has only one command of each name.`,
          [
            `Take it out of one of them. To move it to ${name}, first enable a revision of ${workflowName} without it, or disable ${workflowName}.`,
            ...issues,
          ],
        )
      }
    },

    /**
     * Register those of `commands` that differ from what Discord last took, each by name and type, up
     * to the first that fails. Resolves those Discord took, and why not all were, or why it's too
     * late to go on from there. One that failed stays unknown, since an earlier try may have made it.
     */
    register: async (
      commands: ReadonlyArray<DeclaredCommand>,
    ): Promise<{ readonly taken: ReadonlyArray<DeclaredCommand>; readonly failed?: string }> => {
      const taken: DeclaredCommand[] = []
      const registered = new Map(
        commands.length === 0
          ? []
          : (await storage.registeredCommands(botId)).map((each) => [keyOf(each), each]),
      )
      const list = lister()
      for (const command of commands) {
        const known = registered.get(keyOf(command))
        if (known && JSON.stringify(known.command) === JSON.stringify(command)) continue
        const failed = (why: string) => ({
          taken,
          failed: `Discord didn't register ${commandLabel(command)}. ${why}`,
        })
        const row = { type: command.type, name: command.name, id: known?.id ?? null }
        if (known?.command === null) {
          // What an earlier change asked for is found now, since its time is forgotten below.
          const listed = await list()
          if (!listed.ok) return failed(listed.why)
          const made = ours(known, listed.value).find((each) => keyOf(each) === keyOf(command))
          row.id = made?.id ?? row.id
        }
        const answer = await ask<{ readonly id: string }>(
          discord,
          { method: 'POST', route, body: command, operationFamily },
          until,
          () =>
            storage.storeRegisteredCommand(botId, { ...row, command: null, askedAt: Date.now() }),
        )
        if (!answer.ok) return failed(answer.why)
        const { id } = answer.value
        await storage.storeRegisteredCommand(botId, { ...row, id, command, askedAt: null })
        taken.push(command)
      }
      return Date.now() > until ? { taken, failed: TOOK_TOO_LONG } : { taken }
    },

    /**
     * Try to remove every registered command that no enabled workflow declares and isn't in `kept`:
     * this change's, and those earlier ones left. Never rejects, since the change it follows is done:
     * resolves what to warn of, which is only what this change dropped.
     */
    sweep: async (
      kept: ReadonlyArray<DeclaredCommand> = [],
    ): Promise<{ readonly warnings: ReadonlyArray<string> }> => {
      const keep = new Set(kept.map(keyOf))
      const mine = before.find(({ workflowName }) => workflowName === name)?.commands ?? []
      const dropped = mine.filter((command) => !keep.has(keyOf(command)))
      const left = new Set<string>()
      const failed = (commands: ReadonlyArray<CommandName>) => (error: unknown) => {
        log(`Bot ${botId} may still show ${labels(commands)}: ${String(error)}`)
        for (const command of commands) left.add(keyOf(command))
      }
      try {
        const registered = await storage.registeredCommands(botId)
        for (const { commands } of await storage.declaredCommands(botId)) {
          for (const command of commands) keep.add(keyOf(command))
        }
        const list = lister()
        for (const command of registered) {
          if (!keep.has(keyOf(command))) await remove(command, list).catch(failed([command]))
        }
      } catch (error) {
        failed(dropped)(error)
      }
      const shown = dropped.filter((command) => left.has(keyOf(command)))
      return {
        warnings:
          shown.length === 0
            ? []
            : [`Discord may still show ${labels(shown)}. Textile tries again ${NEXT_CHANGE}`],
      }
    },
  }
}
