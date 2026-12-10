import { builtinModules } from 'node:module'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

/**
 * Workers run what `@textile/isolate/cloud` exports: central manages workflows and runs scripts
 * from it. workerd's Node compatibility covers these built-ins and no others; a process, a
 * socket server, a file, or esbuild itself would fail there, at load or at first use.
 */
const WORKERS_NODE = new Set(['async_hooks', 'buffer', 'crypto', 'events', 'path', 'util'])

it('pulls in no module a Worker lacks', async () => {
  const { metafile } = await build({
    entryPoints: [new URL('../src/cloud.ts', import.meta.url).pathname],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'import'],
    // Node built-ins stay imports, so the check below sees each one named.
    external: [...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
    logLevel: 'silent',
  })
  const builtins = new Set(
    Object.values(metafile.inputs).flatMap(({ imports }) =>
      imports
        .filter(({ external }) => external)
        .map(({ path }) => path.replace(/^node:/, '').split('/')[0] ?? path),
    ),
  )
  expect([...builtins].filter((name) => !WORKERS_NODE.has(name))).toEqual([])
  const sources = Object.keys(metafile.inputs)
  expect(sources.filter((source) => /node_modules\/(esbuild|workerd)\//.test(source))).toEqual([])
})
