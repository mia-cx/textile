import type { BuildOptions, build, Message, transform } from 'esbuild'
import { type Dependencies, type Installed, install } from './dependencies.ts'
import { ScriptBuildError } from './errors.ts'
import { ENTRY, GLOB_IMPORT, inMemory, NAMESPACE } from './resolve.ts'
import { unexportedHandlers, unsupportedUses } from './unsupported.ts'

/** esbuild's API: the native binary in Node, or esbuild-wasm in the bundling Worker. */
export interface Esbuild {
  readonly build: typeof build
  readonly transform: typeof transform
}

/** A workflow's bundle, its dependencies included, is stored with every revision. */
const BUNDLE_LIMIT_BYTES = 10 * 1024 * 1024

/** How discord.js, and every package a workflow imports, is bundled for workerd. */
export const WORKERD = {
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'neutral',
  target: 'es2023',
  conditions: ['workerd', 'worker', 'browser', 'require'],
  mainFields: ['browser', 'module', 'main'],
  logLevel: 'silent',
} satisfies BuildOptions

/** esbuild names the output format; an agent needs to know what to change instead. */
const TOP_LEVEL_AWAIT = /^Top-level await is currently not supported/

/** A bare import a workflow's own source makes that no dependency provides. */
const UNRESOLVED = /^Could not resolve "[^./]/

/** A glob import, `require('./dir/' + name)`, that matched nothing. */
const UNMATCHED_GLOB = /^Could not resolve (?:require|import)\(".*\*.*"\)$/

const DEPENDENCY = /^node_modules\//

/** A file as an agent knows it: `workflow.ts`, or a path in its installed dependencies. */
const shown = (file: string) => file.replace(`${NAMESPACE}:/`, '')

const describeMessage = ({ text, location }: Message) => {
  const file = location === null ? undefined : shown(location.file)
  const reason = TOP_LEVEL_AWAIT.test(text)
    ? 'Top-level await is not supported; await inside the default export instead.'
    : file === 'workflow.ts' && UNRESOLVED.test(text)
      ? `${text}; list it in dependencies.`
      : UNMATCHED_GLOB.test(text)
        ? GLOB_IMPORT
        : text
  return location === null ? reason : `${file}:${location.line}:${location.column + 1}: ${reason}`
}

/** Turns esbuild's failure into a ScriptBuildError, its messages as `file:line: text` issues. */
export const buildError =
  (message?: string) =>
  (error: { errors?: ReadonlyArray<Message> }): never => {
    if (error.errors === undefined) throw error
    throw new ScriptBuildError(error.errors.map(describeMessage), message)
  }

/**
 * Compile a one-off script's source into the CommonJS module an isolate runs as `script.js`. It is
 * only transformed, never bundled, so its imports never reach a filesystem: inside the isolate,
 * `require` and `import()` resolve only the runtime's modules and Node built-ins.
 */
export const compileScript = async (
  source: string,
  esbuild: Pick<Esbuild, 'transform'>,
): Promise<string> => {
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
  return script.code
}

/**
 * Bundle a workflow's source with its installed dependencies into the CommonJS module its
 * isolates run as `script.js`. Every module comes from `files`, never a filesystem. discord.js,
 * `textile`, and Node built-ins stay imports, resolved inside workerd to the runtime's own
 * modules, whatever a package of the same name holds.
 */
export const bundleWorkflow = async (
  source: string,
  files: Installed['files'],
  esbuild: Esbuild,
): Promise<string> => {
  const result = await esbuild
    .build({
      ...WORKERD,
      entryPoints: [ENTRY],
      // Compiles `import()` to `require()` too, or a CommonJS module's namespace hides its names.
      supported: { 'dynamic-import': false },
      plugins: [inMemory(source, files, WORKERD.conditions, WORKERD.mainFields)],
    })
    .catch((error: { errors?: ReadonlyArray<Message> }) =>
      buildError(
        error.errors?.some(({ location }) => DEPENDENCY.test(shown(location?.file ?? '')))
          ? "A dependency can't run in a workflow."
          : 'The workflow did not build.',
      )(error),
    )
  const [output] = result.outputFiles
  if (output === undefined) throw new Error('esbuild produced no output.')
  if (output.contents.byteLength > BUNDLE_LIMIT_BYTES) {
    throw new ScriptBuildError(
      ['dependencies: import fewer or smaller packages.'],
      `The workflow bundles to more than ${BUNDLE_LIMIT_BYTES / 1024 / 1024} MB.`,
    )
  }
  return output.text
}

/** A workflow as an agent publishes it: its source and the npm packages it imports. */
export interface WorkflowSource extends Dependencies {
  readonly source: string
}

/** What a revision stores: the bundle its isolates run, and every package installed into it. */
export interface BuiltWorkflow {
  readonly bundle: string
  readonly packages: ReadonlyArray<string>
}

/**
 * Builds a workflow for publishing. Every failure the agent can fix is a ScriptBuildError with
 * the same message and issues, wherever it bundles.
 */
export type Bundler = (workflow: WorkflowSource) => Promise<BuiltWorkflow>

/**
 * Bundle with `esbuild` in this process, installing from `registry`: check the source for what
 * can't run in an isolate, install its dependencies, and bundle them together.
 */
export const makeBundler =
  (esbuild: Esbuild, registry?: string): Bundler =>
  async ({ source, dependencies, lockfile }) => {
    const misuses = await unsupportedUses(source, esbuild)
    if (misuses.length > 0) {
      throw new ScriptBuildError(
        misuses,
        "The workflow uses discord.js features workflows can't run.",
      )
    }
    const handlers = await unexportedHandlers(source, esbuild)
    if (handlers.length > 0) {
      throw new ScriptBuildError(
        [
          // In the words `schedule()` uses at runtime for the calls this can't see.
          'source: each run ends with its work, so a later run can only call a top-level export. Export the handler, as in `export async function lift(payload) { ... }`, and pass it to schedule() by name.',
        ],
        `schedule() is given ${handlers.join(', ')} as its handler, which is not a top-level export.`,
      )
    }
    const { files, packages } =
      Object.keys(dependencies).length === 0 && lockfile === undefined
        ? { files: new Map(), packages: [] }
        : await install({ dependencies, ...(lockfile !== undefined && { lockfile }) }, registry)
    return { bundle: await bundleWorkflow(source, files, esbuild), packages }
  }
