import { readFile } from 'node:fs/promises'
import { builtinModules, createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  type Bundler,
  buildError,
  bundleWorkflow as bundleWith,
  type Esbuild,
  hardCodedIds,
  makeBundler,
  STUBS,
  WORKERD,
} from '@textile/workflow-bundle'
import { build, type Plugin, transform } from 'esbuild'
import { compiling } from './esbuild.ts'

export { ScriptBuildError } from '@textile/workflow-bundle'

const runtimeFile = (name: string) => fileURLToPath(new URL(`../runtime/${name}`, import.meta.url))

const NODE_BUILTINS = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)]

/** esbuild's native service, started afresh if it died. */
const esbuild: Esbuild = {
  build: (options) => compiling(() => build(options)),
  transform: (input, options) => compiling(() => transform(input, options)),
}

/** One module in an isolate's workerd config. */
export interface ScriptModule {
  readonly name: string
  readonly type: 'esModule' | 'commonJsModule'
  readonly source: string
}

/** undici and ws as the stubs every bundle takes in their place. */
const stubs: Plugin = {
  name: 'stubs',
  setup(build) {
    build.onResolve({ filter: /^(?:undici|ws)$/ }, ({ path }) => ({ path, namespace: 'stub' }))
    build.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({
      contents: STUBS[path] ?? '',
      loader: 'js',
    }))
  },
}

/**
 * discord.js with the shim's Client, bundled once per process as a CommonJS module. CommonJS, so a
 * script's named imports become property reads and need no static export list. `textile` holds
 * what a workflow has beyond discord.js, such as its KV store.
 */
let runtime: Promise<ReadonlyArray<ScriptModule>> | undefined
export const loadRuntime = (): Promise<ReadonlyArray<ScriptModule>> => {
  runtime ??= Promise.all([
    readFile(runtimeFile('entry.js'), 'utf8'),
    readFile(runtimeFile('textile.js'), 'utf8'),
    esbuild.build({
      ...WORKERD,
      entryPoints: [runtimeFile('shim.js')],
      // Keeps esbuild's source comments relative to runtime/, whatever the relay's cwd.
      absWorkingDir: runtimeFile(''),
      external: NODE_BUILTINS,
      alias: { 'discord.js-real': createRequire(import.meta.url).resolve('discord.js') },
      plugins: [stubs],
    }),
  ]).then(([entry, textile, shim]): ReadonlyArray<ScriptModule> => {
    const [output] = shim.outputFiles
    if (output === undefined) throw new Error('esbuild produced no output.')
    return [
      { name: 'entry.js', type: 'esModule', source: entry },
      { name: 'discord.js', type: 'commonJsModule', source: output.text },
      { name: 'textile', type: 'commonJsModule', source: textile },
    ]
  })
  // A failed build is forgotten, so the next run builds again; runs waiting on it share its error.
  const building = runtime
  building.catch(() => {
    if (runtime === building) runtime = undefined
  })
  return building
}

/** The modules an isolate runs agent code with: the entry, discord.js, and `script.js`. */
export const withRuntime = async (script: string): Promise<ReadonlyArray<ScriptModule>> => [
  ...(await loadRuntime()),
  { name: 'script.js', type: 'commonJsModule', source: script },
]

/**
 * Compile agent source into the modules an isolate runs: the entry, discord.js, and the script.
 *
 * The script is only transformed, never bundled, so its imports never reach a filesystem: inside
 * workerd, `require` and `import()` resolve only these modules and Node built-ins.
 */
export const prepareScript = async (source: string): Promise<ReadonlyArray<ScriptModule>> => {
  const script = await esbuild
    .transform(source, {
      loader: 'ts',
      format: 'cjs',
      target: 'es2023',
      sourcefile: 'script.ts',
      // Compiles `import()` to `require()` too, or a CommonJS module's namespace hides its names.
      supported: { 'dynamic-import': false },
      logLevel: 'silent',
    })
    .catch(buildError())
  return withRuntime(script.code)
}

/** Bundle a workflow without dependencies, as revisions stored before bundles were. */
export const bundleWorkflow = (source: string): Promise<string> =>
  bundleWith(source, new Map(), esbuild)

/** The Discord IDs written into a workflow's literals: what per-server settings should hold. */
export const hardCodedIdsIn = (source: string): Promise<ReadonlyArray<string>> =>
  hardCodedIds(source, esbuild)

/** Publishing's bundler in this process, installing from `registry`, npm's by default. */
export const localBundler = (registry?: string): Bundler => makeBundler(esbuild, registry)
