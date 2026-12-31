import { remoteScriptTools, ScriptBuildError } from '@textile/workflow-bundle'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { bundlerServer } from '../src/testing.ts'

/**
 * What central on Cloudflare needs esbuild for, from the bundling Worker as wrangler bundles it:
 * compiling a script and finding what publishing warns about. Neither installs anything.
 */
let worker: Awaited<ReturnType<typeof bundlerServer>>
let tools: ReturnType<typeof remoteScriptTools>

beforeAll(async () => {
  worker = await bundlerServer('http://127.0.0.1:9/')
  tools = remoteScriptTools(worker.connection)
}, 60_000)

afterAll(() => worker?.close())

it('compiles a TypeScript script into the CommonJS module an isolate runs', async () => {
  const code = await tools.compileScript(
    "import { Routes } from 'discord.js'\nexport default async ({ client }: { client: unknown }) => Routes.user()",
  )
  expect(code).toContain('require("discord.js")')
  expect(code).toContain('module.exports')
  expect(code).not.toContain(': unknown')
})

it('answers a script that does not compile with the issues an agent can fix', async () => {
  const failed = await tools.compileScript('export default async ( => 1').catch((error) => error)
  expect(failed).toBeInstanceOf(ScriptBuildError)
  expect((failed as ScriptBuildError).issues.join('\n')).toMatch(/^script\.ts:1:/)
})

it('finds the Discord IDs and collectors in a source', async () => {
  const scan = await tools.scanSource(
    "const channel = '123456789012345678'\nexport const ask = (m) => m.awaitReactions(channel)",
  )
  expect(scan).toEqual({ ids: ['123456789012345678'], collectors: ['awaitReactions'] })
})
