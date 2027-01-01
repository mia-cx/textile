import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CommandOptions } from '../src/bot.ts'
import { deploy } from '../src/deploy.ts'
import { rollBack, setSecret, showLogs } from '../src/operate.ts'

const BOT_ID = '345678901234567890'
const GRANTS = { families: [], operations: [], hosts: [], agents: [] }

/** What the relay answers each tool the commands call. */
const ANSWERS: Readonly<Record<string, object>> = {
  discord_workflow_list: { workflows: [], changes: [] },
  discord_workflow_publish: { revision: 1, warnings: [] },
  discord_workflow_enable: {
    revision: 1,
    route: null,
    schedules: [],
    grants: GRANTS,
    warnings: ['Discord may still show /shop.'],
  },
  discord_workflow_logs: { runs: [] },
  discord_secret_set: {},
}

interface ToolCall {
  readonly params: { readonly name: string; readonly arguments: { readonly bot_id?: string } }
}

let directory: string
const print = () => {}
/** Each request's tool, the bot it names, and the token it sends. */
const sent: Array<readonly [string, string | undefined, string | null]> = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'textile-bot-'))
  sent.length = 0
  await writeFile(
    join(directory, 'textile.toml'),
    `application_id = "${BOT_ID}"\n[workflows.hello]\nmain = "hello.js"`,
  )
  await writeFile(join(directory, 'hello.js'), 'export default {}')
  await writeFile(
    join(directory, 'login.json'),
    JSON.stringify({ resource: 'https://relay.test/mcp', client_id: 'c', access_token: 'login' }),
  )
  vi.stubEnv('DISCORD_MCP_CONFIG_DIR', directory)
  vi.stubEnv('DISCORD_BOT_TOKEN', undefined)
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.headers.get('authorization') === 'Bot saved') {
      return Response.json({ id: '345678901234567891', name: 'Another Bot' })
    }
    if (new URL(request.url).host !== 'relay.test') throw new Error(`Asked ${request.url}`)
    const { params } = (await request.json()) as ToolCall
    sent.push([params.name, params.arguments.bot_id, request.headers.get('x-discord-bot-token')])
    const result = { structuredContent: { data: ANSWERS[params.name] } }
    return Response.json({ jsonrpc: '2.0', id: 1, result })
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

it.each([
  {
    command: 'deploy',
    run: (at: CommandOptions) => deploy({ ...at, confirm: undefined, yes: false }),
    tools: ['discord_workflow_list', 'discord_workflow_publish', 'discord_workflow_enable'],
  },
  {
    command: 'logs',
    run: (at: CommandOptions) => showLogs({ ...at, failed: false }),
    tools: ['discord_workflow_logs'],
  },
  {
    command: 'rollback',
    run: (at: CommandOptions) => rollBack({ ...at, name: 'hello', revision: 1 }),
    tools: ['discord_workflow_enable'],
  },
  {
    command: 'secret set',
    run: (at: CommandOptions) => setSecret({ ...at, name: 'KEY', read: async () => 'value' }),
    tools: ['discord_secret_set'],
  },
])(
  '$command needs no bot token: it names the bot in textile.toml, or its environment',
  async ({ run, tools }) => {
    await run({ directory, print })
    expect(sent.splice(0)).toEqual(tools.map((tool) => [tool, BOT_ID, null]))

    const dev = '456789012345678901'
    await writeFile(
      join(directory, 'textile.toml'),
      `application_id = "${BOT_ID}"
     [env.dev]
     application_id = "${dev}"
     [workflows.hello]
     main = "hello.js"`,
    )
    const lines: string[] = []
    const at = { directory, print: (line: string) => void lines.push(line) }
    await run({ ...at, environment: 'dev' })
    expect(sent.splice(0)).toEqual(tools.map((tool) => [tool, dev, null]))
    // A warning never stops a command.
    expect(lines.some((line) => line.includes('Warning: Discord may still show /shop.'))).toBe(
      tools.includes('discord_workflow_enable'),
    )
    expect(lines[0]).toMatch(
      /^(Deploying to|Acting on) application 456789012345678901, environment dev$/,
    )
    await expect(run({ ...at, environment: 'prod' })).rejects.toThrow(
      'no environment prod. Use dev.',
    )

    // Without a bot of its own, a project acts on no environment by accident.
    await writeFile(
      join(directory, 'textile.toml'),
      `[env.dev]\napplication_id = "${dev}"\n[workflows.hello]\nmain = "hello.js"`,
    )
    await expect(run(at)).rejects.toThrow('Name an environment with --env: dev.')
    expect(sent).toEqual([])
  },
)

it('names the environment in a command it tells someone to run', async () => {
  await writeFile(
    join(directory, 'textile.toml'),
    `[env.dev]
     application_id = "${BOT_ID}"
     [workflows.hello]
     main = "hello.js"
     grants = { families = ["message"] }`,
  )
  const at = { directory, environment: 'dev', print }
  await expect(deploy({ ...at, confirm: undefined, yes: false })).rejects.toThrow(
    'Run textile deploy --env dev --yes',
  )
  await expect(rollBack({ ...at, name: 'hello', revision: undefined })).rejects.toThrow(
    'textile rollback hello <revision> --env dev',
  )
})

it('leaves out a saved token of another bot, but says so when it was set for this command', async () => {
  await writeFile(join(directory, 'bot.env'), 'DISCORD_BOT_TOKEN=saved\n')
  await showLogs({ directory, print, failed: false })
  expect(sent).toEqual([['discord_workflow_logs', BOT_ID, null]])

  vi.stubEnv('DISCORD_BOT_TOKEN', 'saved')
  await expect(showLogs({ directory, print, failed: false })).rejects.toThrow(
    'belongs to Another Bot',
  )
})

it('asks before a workflow may send messages to an agent, naming it', async () => {
  await writeFile(
    join(directory, 'textile.toml'),
    `application_id = "${BOT_ID}"\n[workflows.hello]\nmain = "hello.js"\ngrants = { agents = ["helper"] }`,
  )

  await expect(deploy({ directory, confirm: undefined, yes: false, print })).rejects.toThrow(
    'hello asks for new grants:\n  agents: helper',
  )
})
