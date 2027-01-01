import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { init } from '../src/init.ts'
import { writeTypes } from '../src/types.ts'

const CLI = join(import.meta.dirname, '..')
const ROOT_MODULES = join(import.meta.dirname, '../../../node_modules')
const DOCS = join(import.meta.dirname, '../../docs/content')
const RUNTIME = join(import.meta.dirname, '../../../packages/isolate/runtime/textile.js')
const TSC = join(ROOT_MODULES, '.bin/tsc')
const TYPESCRIPT_BLOCK = /^( *)```ts\n([\s\S]*?)^ *```$/gm

/**
 * What an example that shows only part of a workflow leaves to the reader. A module's own imports
 * and constants come before these.
 */
const LEFT_OUT = `
  import type * as discord from 'discord.js'
  declare global {
    const db: typeof import('textile').db
    const client: discord.Client
    const Events: typeof discord.Events
    const PermissionFlagsBits: typeof discord.PermissionFlagsBits
    const interaction: discord.ChatInputCommandInteraction
    const message: discord.Message
    const csv: string
    const guild: string
    const member: string
    const item: string
    const cost: number
  }`

/** What the types refuse. TypeScript also fails on an \`@ts-expect-error\` that nothing needs. */
const MISTAKES = `
  import { Client, ContextMenuCommandBuilder, SlashCommandBuilder } from 'discord.js'
  import { defineSettings, schedule, secrets } from 'textile'

  // @ts-expect-error: textile.toml doesn't declare it.
  await secrets.get('WEATHER_API_KYE')

  const autorole = defineSettings({
    name: 'autorole',
    description: 'Give new members a role',
    settings: { role: { type: 'role', description: 'The role' } },
  })
  new Client({
    intents: [],
    commands: [
      autorole.command,
      new SlashCommandBuilder().setName('shop').setDescription('Open the shop'),
      new ContextMenuCommandBuilder().setName('Report').setType(3),
      { name: 'ban', description: 'Ban someone' },
    ],
  })
  // @ts-expect-error: a command has a name.
  new Client({ intents: [], commands: [{ description: 'Ban someone' }] })
  const settings = await autorole.get('1')
  // @ts-expect-error: not a setting of this feature.
  settings?.rle
  // @ts-expect-error: unset until someone chooses one.
  settings?.role.length
  // @ts-expect-error: not a type a setting has.
  defineSettings({ name: 'a', description: 'a', settings: { a: { type: 'number', description: 'a' } } })

  export const lift = (payload: { userId: string }) => payload.userId
  // @ts-expect-error: lift takes a user ID.
  await schedule('10m', lift, { guildId: '1' })
  // @ts-expect-error: lift takes a payload.
  await schedule('10m', lift)
`

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'textile-types-'))
})
afterEach(() => rm(directory, { recursive: true, force: true }))

/** Every TypeScript example in the docs, by a name that says where it is. */
const docsExamples = async () => {
  const pages = (await readdir(DOCS)).filter((name) => name.endsWith('.md'))
  const examples = await Promise.all(
    pages.map(async (page) => {
      const text = await readFile(join(DOCS, page), 'utf8')
      return [...text.matchAll(TYPESCRIPT_BLOCK)].map(({ index, 2: code }) => {
        const line = text.slice(0, index).split('\n').length
        return [`${page}-line-${line}.ts`, `${code}\nexport {}`] as const
      })
    }),
  )
  return examples.flat()
}

/** The names a workflow can import from `textile` as it runs. */
const runtimeExports = async () => {
  const { outputFiles } = await build({
    entryPoints: [RUNTIME],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'neutral',
    // It writes to `exports` in a package of ES modules, which works and warns.
    logLevel: 'error',
  })
  const module = { exports: {} }
  new Function('module', 'exports', outputFiles[0]?.text ?? '')(module, module.exports)
  return Object.keys(module.exports)
}

it("types everything a workflow can import, the docs' examples, and the mistakes in them, in a new project", async () => {
  await init(directory, '123456789012345678', () => {})
  const examples = await docsExamples()
  expect(examples.length).toBeGreaterThan(20)
  const files = {
    'textile.toml': `
      application_id = "123456789012345678"
      [workflows.weather]
      main = "weather.ts"
      secrets = ["WEATHER_API_KEY", "WEBHOOK_SECRET"]`,
    'left-out.d.ts': LEFT_OUT,
    'mistakes.ts': MISTAKES,
    // Fails on a name only the types have, and on one only the runtime has.
    'exports.ts': `
      import * as textile from 'textile'
      export const names: Record<keyof typeof textile, true> = {
        ${(await runtimeExports()).map((name) => `${name}: true`).join(', ')}
      }`,
    ...Object.fromEntries(examples),
  }
  for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text)
  await mkdir(join(directory, 'node_modules/@types'), { recursive: true })
  await symlink(join(CLI, 'node_modules/discord.js'), join(directory, 'node_modules/discord.js'))
  await symlink(join(ROOT_MODULES, '@types/node'), join(directory, 'node_modules/@types/node'))

  await writeTypes(directory)
  const errors = await new Promise<string>((done) => {
    execFile(TSC, ['--project', directory, '--pretty', 'false'], { cwd: directory }, (_, stdout) =>
      done(stdout),
    )
  })
  expect(errors).toBe('')
})
