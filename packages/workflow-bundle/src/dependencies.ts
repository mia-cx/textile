import semver from 'semver'
import { ScriptBuildError } from './errors.ts'
import { untar } from './tar.ts'

export const NPM_REGISTRY = 'https://registry.npmjs.org/'
/** Modules every isolate already holds, which no bundle may replace. */
export const RUNTIME_MODULES = ['discord.js', 'textile']
const DIRECT_DEPENDENCY_LIMIT = 100
const INSTALL_TIMEOUT_MS = 120_000
/**
 * Every tarball together, downloaded and unpacked. The bundling Worker holds them all in its
 * 128 MB, beside esbuild.
 */
const INSTALL_LIMIT_BYTES = 64 * 1024 * 1024
/** Where npm places a package: nested `node_modules` directories, never out of the install. */
const INSTALL_PATH =
  /^node_modules\/(?:(?:@[^/.][^/]*\/)?[^/.][^/]*\/node_modules\/)*(?:@[^/.][^/]*\/)?[^/.][^/]*$/
/** npm's own package-name rule. */
const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
/** Versions, ranges, and tags. Paths, URLs, git, and `npm:` aliases all contain `/` or `:`. */
const REGISTRY_SPEC = /^[^./:\\][^/:\\]*$/
/** `npm:name@range`, which a package's own dependencies may use to install under another name. */
const ALIAS_SPEC = /^npm:((?:@[^/@]+\/)?[^/@]+)(?:@(.*))?$/
/** Strongest first, as npm checks them. */
const INTEGRITY_ALGORITHMS = {
  sha512: 'SHA-512',
  sha384: 'SHA-384',
  sha256: 'SHA-256',
  sha1: 'SHA-1',
}

/** The npm packages a workflow imports. */
export interface Dependencies {
  /** Package names to versions, ranges, or tags. */
  readonly dependencies: Readonly<Record<string, string>>
  /** A package-lock.json for them, to install exactly the versions it pins. */
  readonly lockfile?: string
}

/** Installed packages: every file by its path in the install, and each package's `name@version`. */
export interface Installed {
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly packages: ReadonlyArray<string>
}

/** The parts of a package-lock.json read here. An agent's may hold anything. */
interface Lockfile {
  readonly packages?: Readonly<
    Record<
      string,
      {
        readonly version?: string
        readonly resolved?: unknown
        readonly integrity?: unknown
        readonly link?: boolean
        /** Shipped inside its parent's tarball, so it has no URL of its own. */
        readonly inBundle?: boolean
        readonly optional?: boolean
        readonly os?: unknown
        readonly cpu?: unknown
      } | null
    >
  >
}

/** One version's manifest, as the registry lists it. */
interface Manifest {
  readonly name?: string
  readonly version: string
  readonly dependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>
  readonly bundleDependencies?: unknown
  readonly bundledDependencies?: unknown
  readonly dist?: {
    readonly tarball?: string
    readonly integrity?: string
    readonly shasum?: string
  }
}

interface Packument {
  readonly 'dist-tags'?: Readonly<Record<string, string>>
  readonly versions?: Readonly<Record<string, Manifest>>
}

/** A package's place in the install and the tarball it comes from. */
interface Placement {
  readonly path: string
  readonly tarball: string
  readonly integrity: unknown
}

const failed = (...issues: ReadonlyArray<string>) =>
  new ScriptBuildError(issues, 'The dependencies could not be installed.')

const checkDependencies = (dependencies: Readonly<Record<string, string>>) => {
  const names = Object.keys(dependencies)
  if (names.length > DIRECT_DEPENDENCY_LIMIT) {
    throw new ScriptBuildError([], `List at most ${DIRECT_DEPENDENCY_LIMIT} dependencies.`)
  }
  const issues = Object.entries(dependencies).flatMap(([name, spec]) => {
    if (RUNTIME_MODULES.includes(name)) {
      return [`dependencies.${name}: remove it; workflows always import the platform’s ${name}.`]
    }
    if (!PACKAGE_NAME.test(name)) return [`dependencies: "${name}" is not an npm package name.`]
    if (!REGISTRY_SPEC.test(spec)) {
      return [`dependencies.${name}: use a version, range, or tag from the npm registry.`]
    }
    return []
  })
  if (issues.length > 0) throw new ScriptBuildError(issues, 'The dependencies are not valid.')
}

/**
 * A lockfile may install only packages from the registry, never a local path or another URL, and
 * must pin every dependency listed beside it, as `npm ci` requires.
 */
const lockfilePlacements = (
  text: string,
  dependencies: Readonly<Record<string, string>>,
  registry: string,
): ReadonlyArray<Placement> => {
  let lock: Lockfile | null
  try {
    lock = JSON.parse(text) as Lockfile | null
  } catch {
    throw new ScriptBuildError(
      ['lockfile: pass the contents of a package-lock.json.'],
      'The lockfile is not valid JSON.',
    )
  }
  const packages = lock?.packages
  if (typeof packages !== 'object' || packages === null) {
    throw new ScriptBuildError(
      ['lockfile: pass a package-lock.json from npm 7 or later.'],
      'The lockfile lists no packages.',
    )
  }
  const issues = Object.entries(packages).flatMap(([path, entry]) => {
    if (path === '') return []
    if (!INSTALL_PATH.test(path)) return [`lockfile: ${path} is not a path under node_modules.`]
    if (entry?.inBundle === true) return []
    const fromRegistry =
      entry?.link !== true &&
      typeof entry?.resolved === 'string' &&
      entry.resolved.startsWith(registry)
    return fromRegistry ? [] : [`lockfile: ${path} is not installed from ${registry}.`]
  })
  if (issues.length > 0) {
    throw new ScriptBuildError(issues, 'The lockfile installs packages from outside the registry.')
  }
  const unpinned = Object.entries(dependencies).flatMap(([name, spec]) => {
    const version = packages[`node_modules/${name}`]?.version
    if (version === undefined) return [`lockfile: it does not install ${name}.`]
    // A tag names no versions to check against.
    return semver.validRange(spec) === null || semver.satisfies(version, spec)
      ? []
      : [`lockfile: it installs ${name}@${version}, outside ${spec}.`]
  })
  if (unpinned.length > 0) {
    throw new ScriptBuildError(unpinned, 'The lockfile does not match the dependencies.')
  }
  return Object.entries(packages).flatMap(([path, entry]) =>
    path === '' ||
    entry === null ||
    entry.inBundle === true ||
    // Native builds for one platform, which npm skips everywhere else and no isolate can load.
    (entry.optional === true && (entry.os !== undefined || entry.cpu !== undefined))
      ? []
      : [{ path, tarball: String(entry.resolved), integrity: entry.integrity }],
  )
}

/** The package a dependency at `path` sees under `name`, nearest `node_modules` first. */
const parentOf = (path: string) => path.replace(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/, '')
const under = (path: string, name: string) =>
  path === '' ? `node_modules/${name}` : `${path}/node_modules/${name}`

/** The version a spec picks: `latest` when it satisfies a range, as npm prefers, else the highest. */
const pick = ({ 'dist-tags': tags = {}, versions = {} }: Packument, spec: string) => {
  const range = semver.validRange(spec === '' ? '*' : spec)
  if (range === null) return tags[spec] === undefined ? undefined : versions[tags[spec]]
  const latest = tags.latest
  if (latest !== undefined && versions[latest] && semver.satisfies(latest, range)) {
    return versions[latest]
  }
  const best = semver.maxSatisfying(Object.keys(versions), range)
  return best === null ? undefined : versions[best]
}

/**
 * Each package's own dependencies to install, once per name: peers as npm 7 installs them, its
 * dependencies over those, and an optional dependency over a required one of the same name, as
 * npm lets it override.
 */
const dependenciesOf = (manifest: Manifest) => {
  const bundled = manifest.bundleDependencies ?? manifest.bundledDependencies
  const shipped = new Set(Array.isArray(bundled) ? bundled.map(String) : [])
  const peers = Object.entries(manifest.peerDependencies ?? {}).filter(
    ([name]) =>
      manifest.peerDependenciesMeta?.[name]?.optional !== true && !RUNTIME_MODULES.includes(name),
  )
  const wanted = new Map<string, { spec: string; optional: boolean }>()
  for (const [name, spec] of [...peers, ...Object.entries(manifest.dependencies ?? {})]) {
    wanted.set(name, { spec, optional: false })
  }
  for (const [name, spec] of Object.entries(manifest.optionalDependencies ?? {})) {
    wanted.set(name, { spec, optional: true })
  }
  return [...wanted]
    .filter(([name]) => !shipped.has(name))
    .map(([name, { spec, optional }]) => ({ name, spec, optional }))
}

/**
 * Resolve `dependencies` and everything they depend on against the registry, placing each
 * package where Node's resolution finds it: at the top when that name is free, nested under the
 * package that needs it when another version holds the name.
 */
const registryPlacements = async (
  dependencies: Readonly<Record<string, string>>,
  registry: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<Placement>> => {
  const packuments = new Map<string, Promise<Packument | undefined>>()
  const packument = (name: string) => {
    let fetched = packuments.get(name)
    if (fetched === undefined) {
      fetched = fetch(new URL(name.replaceAll('/', '%2f'), registry), {
        headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
        signal,
        // A redirect could lead off the registry, so it fails the install like any other answer.
        redirect: 'manual',
      }).then((response) =>
        response.status === 404 ? undefined : (ok(response, name).json() as Promise<Packument>),
      )
      packuments.set(name, fetched)
    }
    return fetched
  }
  const placed = new Map<string, Manifest>()
  /** The package Node finds under `name` from `from`, nearest `node_modules` first. */
  const visible = (from: string, name: string) => {
    for (let dir = from; ; dir = parentOf(dir)) {
      const found = placed.get(under(dir, name))
      if (found !== undefined || dir === '') return found
    }
  }
  const placements: Placement[] = []
  /** Places what `wanted` needs unless a visible package satisfies it, and lists its own needs. */
  const place = async (wanted: Wanted): Promise<ReadonlyArray<Wanted>> => {
    const { source, spec } = registrySpec(wanted)
    const found = visible(wanted.from, wanted.name)
    if (found?.name === source && semver.satisfies(found.version, spec || '*')) return []
    const manifest = pick((await packument(source)) ?? {}, spec)
    if (manifest === undefined) {
      if (wanted.optional) return []
      throw failed(`${wanted.by}: no version of ${source} in the registry matches "${spec}".`)
    }
    const tarball = manifest.dist?.tarball ?? ''
    if (!tarball.startsWith(registry)) {
      throw failed(`${source}@${manifest.version}: its tarball is not on ${registry}.`)
    }
    const path = under(found === undefined ? '' : wanted.from, wanted.name)
    placed.set(path, { ...manifest, name: source })
    placements.push({
      path,
      tarball,
      integrity: manifest.dist?.integrity ?? sha1Integrity(manifest.dist?.shasum),
    })
    return dependenciesOf(manifest).map((dependency) => ({
      ...dependency,
      from: path,
      by: `${source}@${manifest.version}`,
    }))
  }
  let level: ReadonlyArray<Wanted> = Object.entries(dependencies)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, spec]) => ({ from: '', by: 'dependencies', name, spec, optional: false }))
  while (level.length > 0) {
    const wanted = level.filter((each) => !(each.optional && registrySpec(each).source === ''))
    // Each level's packuments download together; placing them stays in order, so it's repeatable.
    for (const each of wanted) packument(registrySpec(each).source).catch(() => {})
    const next: Wanted[] = []
    for (const each of wanted) next.push(...(await place(each)))
    level = next
  }
  return placements
}

/** A dependency some package needs, and where that package sits in the install. */
interface Wanted {
  readonly from: string
  readonly by: string
  readonly name: string
  readonly spec: string
  readonly optional: boolean
}

/**
 * The registry package and range a dependency names: its own, or an `npm:` alias's. An optional
 * dependency from elsewhere is skipped, with no source; a required one fails the install.
 */
const registrySpec = ({ name, spec, by, optional }: Wanted) => {
  const alias = ALIAS_SPEC.exec(spec)
  if (alias !== null) return { source: alias[1] ?? '', spec: alias[2] ?? '' }
  // A package may list a dependency with no range at all, which takes any version.
  if (spec === '' || REGISTRY_SPEC.test(spec)) return { source: name, spec }
  if (optional) return { source: '', spec }
  throw failed(`${by}: ${name} comes from ${spec}, not the npm registry.`)
}

const ok = (response: Response, what: string) => {
  if (!response.ok) throw failed(`${what}: the registry answered ${response.status}.`)
  return response
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

/** The registry's older SHA-1 hex digest, as an integrity string. */
const sha1Integrity = (shasum: string | undefined) =>
  shasum === undefined
    ? undefined
    : `sha1-${base64(Uint8Array.from(shasum.match(/../g) ?? [], (hex) => Number.parseInt(hex, 16)))}`

/** Whether `bytes` match the strongest hash `integrity` names that this runtime can check. */
const verify = async (bytes: Uint8Array<ArrayBuffer>, integrity: unknown, what: string) => {
  const hashes = typeof integrity === 'string' ? integrity.trim().split(/\s+/) : []
  for (const [prefix, algorithm] of Object.entries(INTEGRITY_ALGORITHMS)) {
    const expected = hashes.find((hash) => hash.startsWith(`${prefix}-`))
    if (expected === undefined) continue
    const actual = `${prefix}-${base64(new Uint8Array(await crypto.subtle.digest(algorithm, bytes)))}`
    if (actual !== expected) throw failed(`${what}: the tarball does not match its integrity hash.`)
    return
  }
  throw failed(`${what}: it has no integrity hash to check the tarball against.`)
}

/**
 * What an install holds in memory at once: downloaded tarballs until they are unzipped, unzipped
 * ones for good, and each copy made between. It fails the install the moment it would run over,
 * so a small tarball that unpacks to gigabytes stops while it unzips.
 */
const memoryBudget = () => {
  let left = INSTALL_LIMIT_BYTES
  return {
    spend: (bytes: number) => {
      left -= bytes
      if (left >= 0) return
      throw new ScriptBuildError(
        ['dependencies: import fewer or smaller packages.'],
        `The dependencies take more than ${INSTALL_LIMIT_BYTES / 1024 / 1024} MB installed.`,
      )
    },
    refund: (bytes: number) => {
      left += bytes
    },
  }
}
type Budget = ReturnType<typeof memoryBudget>

/**
 * A stream's bytes as one array. Its chunks and their copy are both charged while it reads, and
 * the chunks refunded once copied.
 */
const collect = async (stream: ReadableStream<Uint8Array>, budget: Budget) => {
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of stream) {
    budget.spend(chunk.length * 2)
    chunks.push(chunk)
    length += chunk.length
  }
  const all = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    all.set(chunk, offset)
    offset += chunk.length
  }
  budget.refund(length)
  return all
}

/** One tarball's files, by their paths in the install, unzipped within `budget`. */
const unpack = async (
  { path, tarball, integrity }: Placement,
  budget: Budget,
  signal: AbortSignal,
) => {
  const response = ok(await fetch(tarball, { signal, redirect: 'manual' }), path)
  const gzipped = await collect(response.body ?? new ReadableStream(), budget)
  await verify(gzipped, integrity, path)
  const unzipped = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(gzipped)
      controller.close()
    },
  }).pipeThrough(new DecompressionStream('gzip'))
  const tar = await collect(unzipped, budget)
  budget.refund(gzipped.length)
  try {
    return untar(tar)
  } catch (error) {
    throw failed(`${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Tarballs downloading at once: as many as a Worker opens connections in parallel. */
const DOWNLOADS = 6

const decoder = new TextDecoder()

/**
 * Install a workflow's dependencies from the registry, exactly as `lockfile` pins them when given,
 * into memory. Tarballs come from the registry alone and must match their integrity hashes, and no
 * package's install scripts run. `packages` lists every installed package as its own manifest
 * names it: a lockfile's versions are what it claims, not what the tarballs it names contain.
 */
export const install = async (
  { dependencies, lockfile }: Dependencies,
  registry = NPM_REGISTRY,
): Promise<Installed> => {
  checkDependencies(dependencies)
  const registryUrl = new URL(registry).href
  const placements =
    lockfile === undefined ? undefined : lockfilePlacements(lockfile, dependencies, registryUrl)
  const signal = AbortSignal.timeout(INSTALL_TIMEOUT_MS)
  try {
    const placed = placements ?? (await registryPlacements(dependencies, registryUrl, signal))
    const budget = memoryBudget()
    const files = new Map<string, Uint8Array>()
    const packages = new Set<string>()
    const queue = [...placed]
    // The first failure is the install's answer: it cancels the other downloads, and none starts.
    let failure: { readonly error: unknown } | undefined
    const cancel = new AbortController()
    const downloading = AbortSignal.any([signal, cancel.signal])
    const addPackage = async (placement: Placement) => {
      const { path } = placement
      for (const [file, contents] of await unpack(placement, budget, downloading)) {
        files.set(`/${path}/${file}`, contents)
      }
      const manifest = files.get(`/${path}/package.json`)
      if (manifest === undefined) return
      let parsed: { name?: unknown; version?: unknown }
      try {
        parsed = JSON.parse(decoder.decode(manifest))
      } catch {
        throw failed(`${path}: its package.json is not valid JSON.`)
      }
      packages.add(`${String(parsed.name)}@${String(parsed.version)}`)
    }
    const download = async () => {
      for (let placement = queue.shift(); placement; placement = queue.shift()) {
        try {
          await addPackage(placement)
        } catch (error) {
          failure ??= { error }
          queue.length = 0
          cancel.abort()
        }
      }
    }
    // Cancelled downloads settle before the install answers, so none outlives it.
    await Promise.all(Array.from({ length: DOWNLOADS }, download))
    if (failure !== undefined) throw failure.error
    return { files, packages: [...packages].sort() }
  } catch (error) {
    if (signal.aborted) {
      throw new ScriptBuildError([], `Installing took longer than ${INSTALL_TIMEOUT_MS / 1000} s.`)
    }
    if (error instanceof ScriptBuildError) throw error
    throw failed(`registry: ${error instanceof Error ? error.message : String(error)}`)
  }
}
