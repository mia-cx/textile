import type { ImportKind, Loader, OnResolveResult, Plugin } from 'esbuild'
import { RUNTIME_MODULES } from './dependencies.ts'
import { STUBS } from './stubs.ts'

/** Where a bundle's files live: esbuild never reads a filesystem, only `files`. */
export const NAMESPACE = 'workflow'
export const ENTRY = '/workflow.ts'
const STUB_DIR = '/.textile/'
/** Why a glob import fails, whichever esbuild runs: no filesystem holds what it would match. */
export const GLOB_IMPORT =
  "An import built from a variable can't be bundled; import each file by name."

/** Node's built-in modules, which stay imports for workerd to provide. */
const NODE_BUILTINS = new Set([
  ...['_http_agent', '_http_client', '_http_common', '_http_incoming', '_http_outgoing'],
  ...['_http_server', '_stream_duplex', '_stream_passthrough', '_stream_readable'],
  ...['_stream_transform', '_stream_wrap', '_stream_writable', '_tls_common', '_tls_wrap'],
  ...['assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console'],
  ...['constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain'],
  ...['events', 'fs', 'fs/promises', 'http', 'http2', 'https', 'inspector', 'inspector/promises'],
  ...['module', 'net', 'os', 'path', 'path/posix', 'path/win32', 'perf_hooks', 'process'],
  ...['punycode', 'querystring', 'readline', 'readline/promises', 'repl', 'stream'],
  ...['stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'sys', 'timers'],
  ...['timers/promises', 'tls', 'trace_events', 'tty', 'url', 'util', 'util/types', 'v8', 'vm'],
  ...['wasi', 'worker_threads', 'zlib'],
])

/** esbuild's own loaders by extension; any other file fails the build, as esbuild fails it. */
const LOADERS: Readonly<Record<string, Loader>> = {
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.json': 'json',
  '.css': 'css',
  '.txt': 'text',
}
/** The extensions esbuild tries on a path that names none, in its order. */
const EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.css', '.json']

const dirname = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'
const extname = (path: string) => {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot)
}
/** An absolute path, `..` never climbing above the root. */
const join = (...parts: ReadonlyArray<string>) => {
  const segments: string[] = []
  for (const segment of parts.join('/').split('/')) {
    if (segment === '..') segments.pop()
    else if (segment !== '' && segment !== '.') segments.push(segment)
  }
  return `/${segments.join('/')}`
}
const packageName = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')

type Conditions = ReadonlySet<string>

/** `exports` or `imports` entry for `subpath`, with what its `*` matched. */
const match = (map: unknown, subpath: string) => {
  const conditional =
    typeof map === 'object' &&
    map !== null &&
    !Array.isArray(map) &&
    !Object.keys(map).some((key) => key.startsWith('.') || key.startsWith('#'))
  if (typeof map === 'string' || Array.isArray(map) || conditional) {
    return subpath === '.' ? { target: map as unknown, star: undefined } : undefined
  }
  if (typeof map !== 'object' || map === null) return undefined
  const entries = map as Readonly<Record<string, unknown>>
  if (Object.hasOwn(entries, subpath) && !subpath.includes('*')) {
    return { target: entries[subpath], star: undefined }
  }
  // The pattern with the longest prefix wins, as Node orders them.
  let best: { key: string; prefix: string; star: string } | undefined
  for (const key of Object.keys(entries)) {
    const star = key.indexOf('*')
    if (star === -1) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (subpath.length < key.length || !subpath.startsWith(prefix) || !subpath.endsWith(suffix))
      continue
    if (best === undefined || prefix.length > best.prefix.length) {
      best = { key, prefix, star: subpath.slice(prefix.length, subpath.length - suffix.length) }
    }
  }
  return best && { target: entries[best.key], star: best.star }
}

/**
 * The path a conditional target picks: undefined when no condition applies, so the next one is
 * tried, and null when the package excludes it.
 */
const pickTarget = (
  target: unknown,
  star: string | undefined,
  conditions: Conditions,
): string | null | undefined => {
  if (typeof target === 'string') return star === undefined ? target : target.replaceAll('*', star)
  if (Array.isArray(target)) {
    for (const option of target) {
      const picked = pickTarget(option, star, conditions)
      if (picked !== undefined) return picked
    }
    return undefined
  }
  if (typeof target === 'object' && target !== null) {
    for (const [condition, option] of Object.entries(target)) {
      if (!conditions.has(condition)) continue
      const picked = pickTarget(option, star, conditions)
      if (picked !== undefined) return picked
    }
    return undefined
  }
  return null
}

/**
 * Resolves and loads every module from `files`, installed packages by their paths in the install,
 * as esbuild resolves them on disk with these `conditions` and `mainFields`: package `exports` and
 * `imports`, main fields, extensions, and index files. discord.js, `textile`, and Node built-ins
 * stay imports, and the stubs replace their packages.
 */
export const inMemory = (
  source: string,
  files: ReadonlyMap<string, Uint8Array>,
  conditions: ReadonlyArray<string>,
  mainFields: ReadonlyArray<string>,
): Plugin => {
  const directories = new Set<string>()
  for (const path of files.keys()) {
    for (let dir = dirname(path); dir !== '/' && !directories.has(dir); dir = dirname(dir)) {
      directories.add(dir)
    }
  }
  const decoder = new TextDecoder()
  const manifests = new Map<string, Readonly<Record<string, unknown>> | undefined>()
  /** `dir`'s package.json, `{}` when it doesn't parse, and undefined when there is none. */
  const manifest = (dir: string) => {
    if (!manifests.has(dir)) {
      const bytes = files.get(`${dir}/package.json`)
      let parsed: unknown
      try {
        parsed = bytes === undefined ? undefined : JSON.parse(decoder.decode(bytes))
      } catch {
        parsed = {}
      }
      manifests.set(
        dir,
        bytes === undefined
          ? undefined
          : typeof parsed === 'object' && parsed !== null
            ? (parsed as Readonly<Record<string, unknown>>)
            : {},
      )
    }
    return manifests.get(dir)
  }
  /** The package `dir` is in: the nearest directory from it up with a package.json. */
  const enclosing = (from: string) => {
    for (let dir = from; dir !== '/'; dir = dirname(dir)) {
      if (manifest(dir) !== undefined) return dir
    }
    return undefined
  }

  const file = (path: string) => (files.has(path) ? path : undefined)
  const withExtension = (path: string) =>
    file(path) ?? EXTENSIONS.map((extension) => file(path + extension)).find(Boolean)
  const index = (dir: string) =>
    EXTENSIONS.map((extension) => file(`${dir}/index${extension}`)).find(Boolean)
  const directory = (dir: string): string | undefined => {
    const fields = manifest(dir) ?? {}
    for (const field of mainFields) {
      const main = fields[field]
      if (typeof main !== 'string') continue
      const found = withExtension(join(dir, main)) ?? index(join(dir, main))
      if (found !== undefined) return found
    }
    return index(dir)
  }
  const path = (target: string) => withExtension(target) ?? directory(target)

  const inPackage = (dir: string, subpath: string, active: Conditions) => {
    const exports = manifest(dir)?.exports
    if (exports === undefined || exports === null) {
      return subpath === '' ? directory(dir) : path(dir + subpath)
    }
    const entry = match(exports, `.${subpath}`)
    const target = entry && pickTarget(entry.target, entry.star, active)
    return target?.startsWith('./') ? file(join(dir, target)) : undefined
  }
  const bare = (specifier: string, from: string, active: Conditions): string | undefined => {
    const name = packageName(specifier)
    const subpath = specifier.slice(name.length)
    for (let dir = from; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name)
      if (directories.has(candidate)) return inPackage(candidate, subpath, active)
      if (dir === '/') return undefined
    }
  }
  const imports = (specifier: string, from: string, active: Conditions) => {
    const dir = enclosing(from)
    const entry = dir === undefined ? undefined : match(manifest(dir)?.imports, specifier)
    const target = entry && pickTarget(entry.target, entry.star, active)
    if (dir === undefined || typeof target !== 'string') return undefined
    return target.startsWith('./') ? file(join(dir, target)) : bare(target, dir, active)
  }

  const resolve = (specifier: string, importer: string, kind: ImportKind): OnResolveResult => {
    if (Object.hasOwn(STUBS, specifier)) {
      return { path: `${STUB_DIR}${specifier}.js`, namespace: NAMESPACE }
    }
    if (
      specifier.startsWith('node:') ||
      NODE_BUILTINS.has(specifier) ||
      RUNTIME_MODULES.includes(packageName(specifier))
    ) {
      return { path: specifier, external: true }
    }
    const active = new Set([
      ...conditions,
      'default',
      kind === 'require-call' || kind === 'require-resolve' ? 'require' : 'import',
    ])
    const from = dirname(importer)
    const found = /^\.\.?(?:\/|$)|^\//.test(specifier)
      ? path(join(from, specifier))
      : specifier.startsWith('#')
        ? imports(specifier, from, active)
        : bare(specifier, from, active)
    if (found === undefined) return { errors: [{ text: `Could not resolve "${specifier}"` }] }
    const extension = extname(found)
    if (!Object.hasOwn(LOADERS, extension)) {
      return {
        errors: [{ text: `No loader is configured for "${extension}" files: ${found.slice(1)}` }],
      }
    }
    const owner = enclosing(dirname(found))
    const sideEffects = owner !== undefined && manifest(owner)?.sideEffects === false
    return { path: found, namespace: NAMESPACE, ...(sideEffects && { sideEffects: false }) }
  }

  return {
    name: 'in-memory',
    setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path: specifier, importer, kind }) =>
        kind === 'entry-point'
          ? { path: ENTRY, namespace: NAMESPACE }
          : resolve(specifier, importer, kind),
      )
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, ({ path: loaded }) => {
        if (loaded === ENTRY) return { contents: source, loader: 'ts' }
        if (loaded.startsWith(STUB_DIR)) {
          const stub = STUBS[loaded.slice(STUB_DIR.length, -'.js'.length)]
          return { contents: stub ?? '', loader: 'js' }
        }
        return { contents: files.get(loaded) ?? '', loader: LOADERS[extname(loaded)] ?? 'js' }
      })
      // Only a glob import, `require('./dir/' + name)`, reaches past this plugin: native esbuild
      // matches it against the host's own files, like a relay secret, and must never load one.
      // The path is withheld, since it would list another directory's files.
      build.onLoad({ filter: /.*/, namespace: 'file' }, () => ({ errors: [{ text: GLOB_IMPORT }] }))
    },
  }
}
