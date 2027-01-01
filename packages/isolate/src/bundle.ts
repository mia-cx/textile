import { readFile } from 'node:fs/promises'
import { builtinModules, createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type Bundler,
  bundleWorkflow as bundleWith,
  compileScript as compileWith,
  type Esbuild,
  install,
  makeBundler,
  type SourceScan,
  STUBS,
  scanSource,
  WORKERD,
} from '@textile/workflow-bundle'
import { build, type Plugin, transform } from 'esbuild'
import { compiling } from './esbuild.ts'
import { type ScriptModule, scriptModule } from './script-module.ts'

export { ScriptBuildError } from '@textile/workflow-bundle'
export type { ScriptModule }

const runtimeFile = (name: string) => fileURLToPath(new URL(`../runtime/${name}`, import.meta.url))

const NODE_BUILTINS = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)]

/** esbuild's native service, started afresh if it died. */
const esbuild: Esbuild = {
  build: (options) => compiling(() => build(options)),
  transform: (input, options) => compiling(() => transform(input, options)),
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

/** The runtime file `name` and what it imports, as one CommonJS module, with the files it came from. */
const bundled = async (name: string) => {
  const { outputFiles, metafile } = await esbuild.build({
    ...WORKERD,
    metafile: true,
    entryPoints: [runtimeFile(name)],
    // Keeps esbuild's source comments relative to runtime/, whatever the relay's cwd.
    absWorkingDir: runtimeFile(''),
    external: NODE_BUILTINS,
    alias: { 'discord.js-real': createRequire(import.meta.url).resolve('discord.js') },
    plugins: [stubs],
  })
  const [output] = outputFiles
  if (output === undefined) throw new Error('esbuild produced no output.')
  return {
    source: output.text,
    files: Object.keys(metafile.inputs).map((file) => resolve(runtimeFile(''), file)),
  }
}

/**
 * discord.js with the shim's Client, bundled as a CommonJS module. CommonJS, so a script's named
 * imports become property reads and need no static export list. `textile` holds what a workflow has
 * beyond discord.js, such as its KV store, with the rules of settings.ts in it. `files` are the files
 * bundled, for whoever ships the modules to ship their licences too.
 */
export const buildRuntime = async (): Promise<{
  readonly modules: ReadonlyArray<ScriptModule>
  readonly files: ReadonlyArray<string>
}> => {
  const [entry, shim, textile] = await Promise.all([
    readFile(runtimeFile('entry.js'), 'utf8'),
    bundled('shim.js'),
    bundled('textile.js'),
  ])
  return {
    modules: [
      { name: 'entry.js', type: 'esModule', source: entry },
      { name: 'discord.js', type: 'commonJsModule', source: shim.source },
      { name: 'textile', type: 'commonJsModule', source: textile.source },
    ],
    files: [...shim.files, ...textile.files],
  }
}

/** The runtime's modules, built once per process. */
let runtime: Promise<ReadonlyArray<ScriptModule>> | undefined
export const loadRuntime = (): Promise<ReadonlyArray<ScriptModule>> => {
  runtime ??= buildRuntime().then(({ modules }) => modules)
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
  scriptModule(script),
]

/** Compile a one-off script's source, as the bundling Worker does for central. */
export const compileScript = (source: string): Promise<string> => compileWith(source, esbuild)

/** Compile agent source into the modules an isolate runs: the entry, discord.js, and the script. */
export const prepareScript = async (source: string): Promise<ReadonlyArray<ScriptModule>> =>
  withRuntime(await compileScript(source))

/** Bundle a workflow without dependencies, as revisions stored before bundles were. */
export const bundleWorkflow = (source: string): Promise<string> =>
  bundleWith(source, new Map(), esbuild)

/** What publishing warns about in a workflow's source. */
export const scanSourceIn = (source: string): Promise<SourceScan> => scanSource(source, esbuild)

/** Publishing's bundler in this process, installing from `registry`, npm's by default. */
export const localBundler = (registry?: string): Bundler => makeBundler(esbuild, registry)

/**
 * The same, for one project built again on every save: packages are installed once, and again only
 * when what they are pinned to changes.
 */
export const projectBundler = (): Bundler => {
  const installed = new Map<string, ReturnType<typeof install>>()
  return makeBundler(esbuild, undefined, (wanted, registry) => {
    const key = JSON.stringify(wanted)
    const known = installed.get(key)
    if (known !== undefined) return known
    const installing = install(wanted, registry)
    installed.set(key, installing)
    installing.catch(() => installed.delete(key))
    return installing
  })
}
