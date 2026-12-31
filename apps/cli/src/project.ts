// A workflow as its author's project holds it, turned into what `discord_workflow_publish` takes: the
// project's own files joined into one module, and the npm packages that module imports, pinned.
import { readdir, readFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { join } from 'node:path'
import { type BuildFailure, build, formatMessages, type Metafile } from 'esbuild'
import { RelayError } from './relay.ts'

const LOCKFILE = 'package-lock.json'
const OTHER_LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
/** Modules Textile provides to every workflow. */
const PROVIDED = ['discord.js', 'textile']

/** What a workflow publishes, besides what textile.toml says about it. */
export interface PublishedCode {
  readonly source: string
  readonly dependencies: Readonly<Record<string, string>>
  /** The package-lock.json entries `dependencies` need. */
  readonly lockfile?: string
}

const packageName = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')

/** What the joined module still imports: npm packages, provided modules, and Node's own. */
const importsOf = (metafile: Metafile) =>
  Object.values(metafile.outputs).flatMap(({ imports }) => imports.filter((each) => each.external))

/**
 * Join `main` and the project files it imports into one module. npm packages stay imports: Textile
 * installs them and builds the bundle, so every client's workflows are built alike.
 */
const joinFiles = async (directory: string, main: string) => {
  const joinAs = (format: 'esm' | 'cjs') =>
    build({
      absWorkingDir: directory,
      entryPoints: [join(directory, main)],
      bundle: true,
      write: false,
      metafile: true,
      format,
      platform: 'neutral',
      packages: 'external',
      target: 'es2023',
      logLevel: 'silent',
    }).catch(async (error: BuildFailure) => {
      if (error.errors === undefined) throw error
      const messages = await formatMessages(error.errors, { kind: 'error' })
      throw new RelayError(messages.map((message) => message.trimEnd()).join('\n'))
    })
  const joined = await joinAs('esm')
  // An ES module nests what a CommonJS entry exports under another `default`, and can't hold a
  // `require('ms')` that Textile's bundler still understands, so either is joined into CommonJS.
  const isCommonJs =
    Object.values(joined.metafile.outputs).some(
      ({ entryPoint }) => entryPoint && joined.metafile.inputs[entryPoint]?.format === 'cjs',
    ) || importsOf(joined.metafile).some(({ kind }) => kind === 'require-call')
  const { outputFiles, metafile } = isCommonJs ? await joinAs('cjs') : joined
  const packages = importsOf(metafile)
    .filter(({ path }) => !isBuiltin(path))
    .map(({ path }) => packageName(path))
    .filter((name) => !PROVIDED.includes(name))
  return { source: outputFiles.map(({ text }) => text).join(''), packages: [...new Set(packages)] }
}

/** The parts of a package-lock.json entry that say what else it needs, and what needs it. */
interface LockEntry {
  /** Only development needs it. */
  readonly dev?: boolean
  /** Development needs it, and a package the project ships can use it. */
  readonly devOptional?: boolean
  readonly dependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>
}

/**
 * `lockfile`, a package-lock.json's text, with only the entries that `names` and what they depend
 * on resolve to. Textile installs every entry it's sent, and a project's lockfile also pins its
 * development tools.
 */
export const trimLockfile = (lockfile: string, names: ReadonlyArray<string>) => {
  const { lockfileVersion, packages } = JSON.parse(lockfile) as {
    readonly lockfileVersion: number
    readonly packages?: Readonly<Record<string, LockEntry>>
  }
  if (packages === undefined) {
    throw new RelayError(`${LOCKFILE} is from npm 6 or older. Run npm install with a newer npm.`)
  }
  const kept: Record<string, LockEntry> = {}
  /**
   * Keep the package that Node finds under `name` from `from`, nearest node_modules first. An
   * optional peer isn't kept when only the project's development needs it, as TypeScript often is.
   */
  const keep = (name: string, from: string, optionalPeer = false): void => {
    if (PROVIDED.includes(name)) return
    const path = `${from}node_modules/${name}`
    const entry = packages[path]
    if (entry === undefined) {
      // npm skips optional packages and unmet peers, and Textile names any other that's missing.
      if (from !== '') keep(name, from.slice(0, from.lastIndexOf('node_modules/')), optionalPeer)
      return
    }
    if (kept[path] !== undefined || (optionalPeer && (entry.dev || entry.devOptional))) return
    kept[path] = entry
    for (const need of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) {
      keep(need, `${path}/`)
    }
    for (const peer of Object.keys(entry.peerDependencies ?? {})) {
      keep(peer, `${path}/`, entry.peerDependenciesMeta?.[peer]?.optional)
    }
  }
  for (const name of names) keep(name, '')
  return JSON.stringify({ lockfileVersion, packages: kept })
}

/** The project's package-lock.json, or why there is none to pin its packages with. */
const readLockfile = async (directory: string) => {
  const files = await readdir(directory)
  if (files.includes(LOCKFILE)) return readFile(join(directory, LOCKFILE), 'utf8')
  const other = OTHER_LOCKFILES.find((name) => files.includes(name))
  throw new RelayError(
    other === undefined
      ? `No ${LOCKFILE} in ${directory}. Run npm install to pin the packages your workflows import.`
      : `Textile reads only npm's ${LOCKFILE}, and this project has ${other}. Remove node_modules, then run npm install.`,
  )
}

/** Read the workflow whose entry file is `main` from the project in `directory`. */
export const readWorkflow = async (directory: string, main: string): Promise<PublishedCode> => {
  const { source, packages } = await joinFiles(directory, main)
  if (packages.length === 0) return { source, dependencies: {} }
  const manifest = await readFile(join(directory, 'package.json'), 'utf8').catch(() => '{}')
  const { dependencies: listed = {} } = JSON.parse(manifest) as {
    readonly dependencies?: Readonly<Record<string, string>>
  }
  const dependencies = Object.fromEntries(
    packages.map((name) => {
      const range = listed[name]
      if (range !== undefined) return [name, range]
      throw new RelayError(
        `${main} imports ${name}, which package.json doesn't list. Run npm install ${name}.`,
      )
    }),
  )
  return {
    source,
    dependencies,
    lockfile: trimLockfile(await readLockfile(directory), packages),
  }
}
