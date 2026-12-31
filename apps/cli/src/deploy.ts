import { findBot } from './bot.ts'
import { CONFIG_FILE, type Grants, grantLines, grantsBeyond, readConfig } from './config.ts'
import { readWorkflow } from './project.ts'
import { mcpRequest, RelayError, SignInError, savedLogin } from './relay.ts'

const PROTOCOL = '2025-06-18'
/**
 * Publishing installs packages and waits its turn to build. Just under the five minutes after which
 * Node's fetch gives up by itself, without saying why.
 */
const PUBLISH_TIMEOUT_MS = 290_000

/** What `discord_workflow_list` says about each workflow, as far as a deploy reads it. */
interface Listing {
  readonly workflows: ReadonlyArray<{
    readonly name: string
    readonly enabled: { readonly grants: Grants } | null
  }>
}

/** What publishing and enabling answer. */
interface Revision {
  readonly revision: number
  readonly route: string | null
  readonly schedules: ReadonlyArray<string>
}

export interface DeployOptions {
  /** The project's directory, which holds textile.toml. */
  readonly directory: string
  /** Asks the person a yes-or-no question. Undefined when nobody is there to answer. */
  readonly confirm: ((question: string) => Promise<boolean>) | undefined
  /** Enable without asking, whatever grants are new. */
  readonly yes: boolean
  /** Shows the person a line. */
  readonly print: (line: string) => void
}

/** Call one of Textile's tools as the bot of `botToken`. A refusal carries the tool's own words. */
const callTool = async <A>(
  botToken: string,
  name: string,
  args: object,
  timeoutMs?: number,
): Promise<A> => {
  const [answer] = await mcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    PROTOCOL,
    { botToken, timeoutMs },
  )
  const result = answer?.result as
    | {
        readonly isError?: boolean
        readonly content: ReadonlyArray<{ readonly text: string }>
        readonly structuredContent: {
          readonly data: A
          readonly error?: { readonly message: string; readonly suggestion?: string }
        }
      }
    | undefined
  if (result === undefined) {
    throw new RelayError(answer?.error?.message ?? 'Textile gave no answer.')
  }
  if (!result.isError) return result.structuredContent.data
  const { error } = result.structuredContent ?? {}
  throw new RelayError(
    error === undefined
      ? (result.content[0]?.text ?? 'Textile gave no reason.')
      : [error.message, error.suggestion].filter(Boolean).join('\n'),
  )
}

/** Run `work`, naming what failed in front of the reason. */
const naming = async <A>(what: string, work: () => Promise<A>): Promise<A> => {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new RelayError(`${what}: Textile took too long to answer. Deploy again.`)
    }
    if (error instanceof RelayError && !(error instanceof SignInError)) {
      throw new RelayError(`${what}: ${error.message}`)
    }
    throw error
  }
}

/**
 * Deploy the project in `directory`: publish each workflow textile.toml lists, then enable them.
 * Nothing is enabled unless every one was published. Resolves false when the person said no.
 */
export const deploy = async ({ directory, confirm, yes, print }: DeployOptions) => {
  const config = await readConfig(directory)
  const workflows = await Promise.all(
    config.workflows.map(async (workflow) => ({
      ...workflow,
      code: await readWorkflow(directory, workflow.main),
    })),
  )
  const { resource } = await savedLogin()
  const bot = await findBot(config.applicationId)
  const listing = await callTool<Listing>(bot.token, 'discord_workflow_list', {})
  const running = new Map(
    listing.workflows.flatMap(({ name, enabled }) => (enabled ? [[name, enabled.grants]] : [])),
  )
  const added = workflows.flatMap(({ name, grants }) => {
    const lines = grantLines(grantsBeyond(grants, running.get(name)))
    return lines.length > 0 ? [`${name} asks for new grants:`, ...lines.map((l) => `  ${l}`)] : []
  })
  if (added.length > 0 && !yes && confirm === undefined) {
    throw new RelayError([...added, 'Run textile deploy --yes to allow them.'].join('\n'))
  }

  print(`Deploying to ${bot.name} (${config.applicationId})`)
  const published: Array<{ readonly name: string; readonly revision: number }> = []
  for (const { name, grants, secrets, database, code } of workflows) {
    const { revision, warnings } = await naming(
      `Publishing ${name} failed, so nothing was enabled`,
      () =>
        callTool<Revision & { readonly warnings: ReadonlyArray<string> }>(
          bot.token,
          'discord_workflow_publish',
          { name, grants, secrets, database, ...code },
          PUBLISH_TIMEOUT_MS,
        ),
    )
    published.push({ name, revision })
    print(`Published ${name}, revision ${revision}`)
    for (const warning of warnings) print(`  Warning: ${warning}`)
  }

  for (const line of added) print(line)
  if (added.length > 0 && !yes && !(await confirm?.('Enable with these grants?'))) {
    print('Nothing was enabled.')
    return false
  }

  for (const { name, revision } of published) {
    const { route, schedules } = await naming(`Enabling ${name} failed`, () =>
      callTool<Revision>(bot.token, 'discord_workflow_enable', { name, revision }),
    )
    print(`Enabled ${name}, revision ${revision}`)
    if (route !== null) print(`  Route: ${new URL(route, resource)}`)
    if (schedules.length > 0) print(`  Schedules (UTC): ${schedules.join(', ')}`)
  }

  for (const name of running.keys()) {
    if (!workflows.some((workflow) => workflow.name === name)) {
      print(`${name} isn't in ${CONFIG_FILE} and keeps running.`)
    }
  }
  return true
}
