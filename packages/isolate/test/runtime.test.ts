import { execFileSync } from 'node:child_process'
import { transform } from 'esbuild'
import { expect, it } from 'vitest'
import { bundleWorkflow, prepareScript, withRuntime } from '../src/bundle.ts'

/** End this process's esbuild service, as when the OS kills it, and wait until esbuild has noticed. */
const killEsbuild = async () => {
  const services = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='])
    .toString()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, ppid, command]) => Number(ppid) === process.pid && /esbuild/.test(command ?? ''))
  expect(services).toHaveLength(1)
  for (const [pid] of services) process.kill(Number(pid), 'SIGKILL')
  await expect
    .poll(() =>
      transform('').then(
        () => 'running',
        (error: Error) => error.message,
      ),
    )
    .toMatch(/^The service (is no longer running|was stopped)/)
}

it('builds the runtime once esbuild’s service has died', async () => {
  await transform('')
  await killEsbuild()
  expect((await withRuntime('')).map(({ name }) => name)).toEqual([
    'entry.js',
    'discord.js',
    'textile',
    'script.js',
  ])
})

it('compiles scripts and workflows once esbuild’s service has died', async () => {
  await prepareScript('export default async () => 1')
  await killEsbuild()
  expect(await prepareScript('export default async () => 1')).toHaveLength(4)
  await killEsbuild()
  expect(
    await bundleWorkflow("import { Client } from 'discord.js'\nnew Client({ intents: [] })"),
  ).toContain('require("discord.js")')
})
