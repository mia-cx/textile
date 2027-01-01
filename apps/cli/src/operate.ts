// What someone does with a bot once it's deployed: read its logs, roll a workflow back, set a secret.
import { stripVTControlCharacters } from 'node:util'
import { type CommandOptions, findBot } from './bot.ts'
import { grantLines, readConfig, targetOf } from './config.ts'
import { RelayError } from './relay.ts'
import { callTool, type Listing, type Revision } from './tools.ts'

/** One run, as `discord_workflow_logs` tells it. */
interface Run {
  readonly workflowName: string
  readonly revision: number
  readonly event: string
  readonly outcome: string
  readonly error: string | null
  readonly logs: ReadonlyArray<string>
  readonly receivedAt: string
  readonly finishedAt: string
  /** The code on someone's computer ran, with `textile dev`. */
  readonly local?: boolean
}

/** The bot a command acts on, told to the person first. */
const botOf = async ({ directory, environment, print }: CommandOptions) => {
  const target = targetOf(await readConfig(directory), environment)
  const { acting, label } = await findBot(target)
  print(`Acting on ${label}`)
  return { acting, flag: target.flag }
}

/**
 * The lines of `text` without terminal control codes. A bot often logs what strangers wrote in
 * Discord, which could otherwise rewrite what the terminal shows.
 */
export const plainLines = (text: string) =>
  stripVTControlCharacters(text)
    .split(/\r?\n/)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what goes.
    .map((line) => line.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ''))

/** Show the bot's most recent runs, or one workflow's, the newest last. */
export const showLogs = async ({
  directory,
  environment,
  print,
  ...query
}: CommandOptions & { readonly name?: string; readonly failed: boolean }) => {
  const { acting } = await botOf({ directory, environment, print })
  const { runs } = await callTool<{ readonly runs: ReadonlyArray<Run> }>(
    acting,
    'discord_workflow_logs',
    query,
  )
  if (runs.length === 0) print(query.failed ? 'No failed runs.' : 'No runs yet.')
  for (const run of runs.toReversed()) {
    const { workflowName, event, outcome, receivedAt, finishedAt } = run
    const took = Date.parse(finishedAt) - Date.parse(receivedAt)
    const ran = `revision ${run.revision}${run.local ? ', local code' : ''}`
    print(`${receivedAt} ${workflowName} ${ran}: ${event} ${outcome} in ${took} ms`)
    const said = run.error === null ? run.logs : [...run.logs, run.error]
    for (const line of said.flatMap(plainLines)) print(`  ${line}`)
  }
}

/**
 * Enable revision `revision` of workflow `name`, or else the last one that ran before the current
 * one. Only an older one counts, so rolling back again goes further back.
 */
export const rollBack = async ({
  name,
  revision,
  ...options
}: CommandOptions & { readonly name: string; readonly revision: number | undefined }) => {
  const { print } = options
  const { acting, flag } = await botOf(options)
  const earlier = async () => {
    const { workflows, changes } = await callTool<Listing>(acting, 'discord_workflow_list', {})
    const current = workflows.find((workflow) => workflow.name === name)?.enabled?.revision
    if (current === undefined) {
      throw new RelayError(
        `${name} isn't running. Name the revision to run: textile rollback ${name} <revision>${flag}.`,
      )
    }
    if (current === 1) throw new RelayError(`${name} runs revision 1, its first.`)
    // Newest first, so a deletion found before an enable means that an earlier workflow of the same
    // name ran that revision, not this one.
    const found = changes.find(
      ({ workflowName, action, revision: changed }) =>
        workflowName === name &&
        (action === 'delete' || (action === 'enable' && (changed ?? current) < current)),
    )
    if (found?.action === 'enable' && found.revision) return found.revision
    // The bot's last few changes don't reach back that far. The revision before was likely the one,
    // but it may never have run, so the person decides.
    throw new RelayError(
      `Textile's recent changes don't show which revision ran before ${current}. To run revision ${current - 1}: textile rollback ${name} ${current - 1}${flag}.`,
    )
  }
  const {
    commands = [],
    warnings = [],
    ...enabled
  } = await callTool<Revision>(acting, 'discord_workflow_enable', {
    name,
    revision: revision ?? (await earlier()),
  })
  print(`Enabled ${name}, revision ${enabled.revision}, with these grants:`)
  for (const line of grantLines(enabled.grants)) print(`  ${line}`)
  if (commands.length > 0) print(`Commands: ${commands.join(', ')}`)
  for (const warning of warnings) print(`Warning: ${warning}`)
}

/** Store the bot's secret `name`, whose value `read` asks for once the bot is known. */
export const setSecret = async ({
  name,
  read,
  ...options
}: CommandOptions & { readonly name: string; readonly read: () => Promise<string> }) => {
  const { acting } = await botOf(options)
  const value = await read()
  await callTool(acting, 'discord_secret_set', { name, value })
  options.print(`Set ${name}.`)
}
