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
  readonly applicationId: string
  readonly workflows: ReadonlyArray<WorkflowConfig>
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

  const root = parse(text)
  known(root, ['application_id', 'workflows'], '')
  const { application_id: id } = root
  const applicationId = typeof id === 'string' && APPLICATION_ID.test(id) ? id : ''
  if (applicationId === '') {
    problems.push(
      'application_id: use the Application ID from the Discord Developer Portal, in quotes.',
    )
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
  return { applicationId, workflows }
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
