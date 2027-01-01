import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse, type TomlTable, type TomlValue } from 'smol-toml'
import { RelayError } from './relay.ts'

export const CONFIG_FILE = 'textile.toml'
/** A Discord ID. */
export const APPLICATION_ID = /^\d{17,20}$/

const GRANT_KINDS = ['families', 'operations', 'hosts', 'agents'] as const

/** What a workflow may do, as `discord_workflow_publish` takes it. */
export type Grants = Readonly<Record<(typeof GRANT_KINDS)[number], ReadonlyArray<string>>>

export interface WorkflowConfig {
  readonly name: string
  /** The entry file, relative to textile.toml. */
  readonly main: string
  readonly grants: Grants
  readonly secrets: ReadonlyArray<string>
  readonly database: boolean
}

export interface Config {
  /** The bot commands act on without `--env`. Absent only in a project with environments. */
  readonly applicationId: string | undefined
  /** Each environment's own application, by the environment's name. */
  readonly environments: ReadonlyMap<string, string>
  readonly workflows: ReadonlyArray<WorkflowConfig>
}

/** The bot a command was asked to act on. */
export interface Target {
  readonly applicationId: string
  /** What to add when naming the bot to the person, so they see which environment it is. */
  readonly suffix: string
  /** The flag that picks it again, with a space before it, for a command the person is told to run. */
  readonly flag: string
}

/** What `--env` names, as it's typed in a shell. */
const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9-]*$/

/** The bot of `environment`, or without one, the project's own. */
export const targetOf = (
  { applicationId, environments }: Config,
  environment: string | undefined,
): Target => {
  const names = [...environments.keys()].join(', ')
  if (environment !== undefined) {
    const named = environments.get(environment)
    if (named !== undefined) {
      return {
        applicationId: named,
        suffix: `, environment ${environment}`,
        flag: ` --env ${environment}`,
      }
    }
    throw new RelayError(
      names === ''
        ? `${CONFIG_FILE} has no environments. Add one, as in [env.${environment}].`
        : `${CONFIG_FILE} has no environment ${environment}. Use ${names}.`,
    )
  }
  if (applicationId === undefined) {
    throw new RelayError(`Name an environment with --env: ${names}.`)
  }
  return { applicationId, suffix: names === '' ? '' : ', no environment', flag: '' }
}

const isTable = (value: TomlValue | undefined): value is TomlTable =>
  typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
const isStrings = (value: TomlValue): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

/** The grants `a` holds that `b` doesn't. */
export const grantsBeyond = (a: Grants, b: Grants | undefined): Grants => {
  const beyond = (kind: keyof Grants) => a[kind].filter((name) => !b?.[kind].includes(name))
  return {
    families: beyond('families'),
    operations: beyond('operations'),
    hosts: beyond('hosts'),
    agents: beyond('agents'),
  }
}

/** One `kind: name, name` line for each kind `grants` holds. */
export const grantLines = (grants: Grants) =>
  GRANT_KINDS.filter((kind) => grants[kind].length > 0).map(
    (kind) => `${kind}: ${grants[kind].join(', ')}`,
  )

/** Read textile.toml's text. Every mistake is reported at once, each by its key. */
export const parseConfig = (text: string): Config => {
  const problems: string[] = []
  const known = (table: TomlTable, keys: ReadonlyArray<string>, where: string) => {
    for (const key of Object.keys(table)) {
      if (!keys.includes(key)) {
        problems.push(`${where}${key}: not a setting. Use ${keys.join(', ')}.`)
      }
    }
  }
  const strings = (value: TomlValue | undefined, where: string) => {
    if (value === undefined) return []
    if (isStrings(value)) return value
    problems.push(`${where}: use a list of strings.`)
    return []
  }
  const grantsOf = (value: TomlValue | undefined, where: string): Grants => {
    const table = isTable(value) ? value : {}
    if (value !== undefined && !isTable(value)) {
      problems.push(`${where}: use a table, as in { families = ["channel"] }.`)
    }
    known(table, GRANT_KINDS, `${where}.`)
    return {
      families: strings(table.families, `${where}.families`),
      operations: strings(table.operations, `${where}.operations`),
      hosts: strings(table.hosts, `${where}.hosts`),
      agents: strings(table.agents, `${where}.agents`),
    }
  }

  const applicationIdOf = (value: TomlValue | undefined, where: string) => {
    if (typeof value === 'string' && APPLICATION_ID.test(value)) return value
    problems.push(
      `${where}application_id: use the Application ID from the Discord Developer Portal, in quotes.`,
    )
    return ''
  }

  const root = parse(text)
  known(root, ['application_id', 'env', 'workflows'], '')
  if (root.env !== undefined && !isTable(root.env)) {
    problems.push('env: name each environment, as in [env.dev].')
  }
  const environments = new Map(
    Object.entries(isTable(root.env) ? root.env : {}).map(([name, value]) => {
      const where = `env.${name}.`
      const table = isTable(value) ? value : {}
      known(table, ['application_id'], where)
      if (!ENVIRONMENT_NAME.test(name)) {
        problems.push(`env.${name}: name it with lowercase letters, digits, and dashes.`)
      }
      return [name, applicationIdOf(table.application_id, where)] as const
    }),
  )
  const applicationId =
    root.application_id === undefined && environments.size > 0
      ? undefined
      : applicationIdOf(root.application_id, '')
  const owners = new Map(applicationId ? [[applicationId, 'application_id']] : [])
  for (const [name, id] of environments) {
    const other = owners.get(id)
    if (id !== '' && other !== undefined) {
      problems.push(
        `env.${name}.application_id: ${other} names the same application. Give each its own, or one deploy replaces the other's.`,
      )
    }
    owners.set(id, `env.${name}`)
  }
  const tables = isTable(root.workflows) ? Object.entries(root.workflows) : []
  if (tables.length === 0) {
    problems.push('workflows: add at least one, as in [workflows.welcome].')
  }
  const workflows = tables.map(([name, value]): WorkflowConfig => {
    const where = `workflows.${name}`
    const table = isTable(value) ? value : {}
    known(table, ['main', 'grants', 'secrets', 'database'], `${where}.`)
    const { main, database = false } = table
    if (typeof main !== 'string') problems.push(`${where}.main: name the workflow's entry file.`)
    if (typeof database !== 'boolean') problems.push(`${where}.database: use true or false.`)
    return {
      name,
      main: String(main),
      grants: grantsOf(table.grants, `${where}.grants`),
      secrets: strings(table.secrets, `${where}.secrets`),
      database: database === true,
    }
  })
  if (problems.length > 0) {
    throw new RelayError([`${CONFIG_FILE} has mistakes:`, ...problems].join('\n  '))
  }
  return { applicationId, environments, workflows }
}

/** Read textile.toml in `directory`. */
export const readConfig = async (directory: string): Promise<Config> => {
  const text = await readFile(join(directory, CONFIG_FILE), 'utf8').catch(() => undefined)
  if (text === undefined) throw new RelayError(`No ${CONFIG_FILE} in ${directory}.`)
  try {
    return parseConfig(text)
  } catch (error) {
    if (error instanceof RelayError) throw error
    throw new RelayError(`${CONFIG_FILE}: ${error instanceof Error ? error.message : error}`)
  }
}
