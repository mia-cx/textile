import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { parseConfig } from '../src/config.ts'
import { readWorkflow, trimLockfile } from '../src/project.ts'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'textile-project-'))
})
afterEach(() => rm(directory, { recursive: true, force: true }))

it('pins only what a workflow imports, each package at the version Node would load', () => {
  const lockfile = JSON.stringify({
    name: 'bot',
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { chalk: '1', shout: '1' }, devDependencies: { typescript: '5' } },
      'node_modules/shout': {
        version: '1.0.0',
        dependencies: { loud: '2', 'discord.js': '14' },
        optionalDependencies: { 'only-on-windows': '1' },
        peerDependencies: { typescript: '5', words: '1', colors: '1' },
        peerDependenciesMeta: { typescript: { optional: true }, colors: { optional: true } },
      },
      'node_modules/shout/node_modules/loud': { version: '2.0.0', dependencies: { words: '1' } },
      'node_modules/loud': { version: '1.0.0' },
      // Two packages that need each other.
      'node_modules/words': { version: '1.0.0', dependencies: { shout: '1' } },
      'node_modules/discord.js': { version: '14.27.0' },
      'node_modules/chalk': { version: '1.0.0' },
      // An optional peer the project chose to install, and one that's only a development tool.
      'node_modules/colors': { version: '1.0.0' },
      'node_modules/typescript': { version: '5.0.0', devOptional: true },
    },
  })
  expect(Object.keys(JSON.parse(trimLockfile(lockfile, ['shout'])).packages).sort()).toEqual([
    'node_modules/colors',
    'node_modules/shout',
    'node_modules/shout/node_modules/loud',
    'node_modules/words',
  ])
})

it("keeps a CommonJS workflow's exports where Textile looks for its fetch handler", async () => {
  await writeFile(
    join(directory, 'route.js'),
    "exports.default = { fetch: () => new Response('ok') }",
  )
  const { source } = await readWorkflow(directory, 'route.js')
  const module = { exports: {} }
  new Function('module', 'exports', source)(module, module.exports)
  expect(module.exports).toEqual({ default: { fetch: expect.any(Function) } })
})

it.each([
  { files: { 'pnpm-lock.yaml': '' }, reason: 'this project has pnpm-lock.yaml' },
  { files: {}, reason: 'Run npm install' },
])('refuses to deploy unpinned packages: $reason', async ({ files, reason }) => {
  const project = {
    'bot.ts': "import shout from 'shout'\nconsole.log(shout('hi'))",
    'package.json': '{ "dependencies": { "shout": "^1.0.0" } }',
    ...files,
  }
  for (const [name, text] of Object.entries(project)) await writeFile(join(directory, name), text)
  await expect(readWorkflow(directory, 'bot.ts')).rejects.toThrow(reason)
})

it('names every mistake in textile.toml by its key', () => {
  const text = `
    application_id = 12345
    [env.dev]
    application_id = "234567890123456789"
    main = "src/dev.ts"
    [env."My Bot"]
    application_id = "234567890123456789"
    [workflows.welcome]
    grants = { famlies = ["channel"], hosts = "example.com" }
    triggers = ["messageCreate"]
  `
  expect(() => parseConfig(text)).toThrow(
    [
      'textile.toml has mistakes:',
      '  env.dev.main: not a setting. Use application_id.',
      '  env.My Bot: name it with lowercase letters, digits, and dashes.',
      '  application_id: use the Application ID from the Discord Developer Portal, in quotes.',
      "  env.My Bot.application_id: env.dev names the same application. Give each its own, or one deploy replaces the other's.",
      '  workflows.welcome.triggers: not a setting. Use main, grants, secrets, database.',
      "  workflows.welcome.main: name the workflow's entry file.",
      '  workflows.welcome.grants.famlies: not a setting. Use families, operations, hosts, agents.',
      '  workflows.welcome.grants.hosts: use a list of strings.',
    ].join('\n'),
  )
})
