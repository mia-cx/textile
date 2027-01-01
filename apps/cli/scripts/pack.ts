// Packs the CLI for npm. Textile's own packages aren't on npm, so the tarball is made from a folder
// of its own, dist/npm/package, where they are bundled into the command. What package.json lists
// under `dependencies` stays a dependency: esbuild and workerd have a binary for each platform, and
// miniflare runs from its own files. What it lists under `devDependencies` is bundled.
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRuntime } from '@textile/isolate/runtime'
import { build } from 'esbuild'

const CLI = join(import.meta.dirname, '..')
const OUT = join(CLI, 'dist/npm')
const PACKAGE = join(OUT, 'package')
const LICENSE = fileURLToPath(new URL('../../../LICENSE', import.meta.url))

/** An npm package's folder, in the path of a file it holds. */
const PACKAGE_FOLDER = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/
const NOTICE_FILE = /^(licen[cs]e|copying|notice)/i
/** Packages published without the licence their repository has: github.com/sapphiredev/utilities. */
const WITHOUT_LICENSE = ['@sapphire/async-queue', '@sapphire/snowflake']
const SAPPHIRE_LICENSE = join(import.meta.dirname, 'sapphire-utilities-license.md')

/** The licences of the npm packages that `files` are from, which ask to go wherever their code goes. */
const notices = async (files: ReadonlyArray<string>) => {
  const folders = new Set(files.flatMap((file) => PACKAGE_FOLDER.exec(file)?.[0] ?? []))
  const entries = await Promise.all(
    [...folders].map(async (folder) => {
      const { name, version, license } = JSON.parse(
        await readFile(join(folder, 'package.json'), 'utf8'),
      )
      const shipped = (await readdir(folder)).filter((file) => NOTICE_FILE.test(file)).sort()
      const paths = WITHOUT_LICENSE.includes(name)
        ? [SAPPHIRE_LICENSE]
        : shipped.map((file) => join(folder, file))
      if (paths.length === 0)
        throw new Error(`${name} ${version} (${license}) has no licence file.`)
      const texts = await Promise.all(paths.map((path) => readFile(path, 'utf8')))
      return `${name} ${version} (${license})\n\n${texts.map((text) => text.trim()).join('\n\n')}\n`
    }),
  )
  return [
    'The textile command includes code from these packages, under their own licences.\n',
    ...entries.sort(),
  ].join(`\n${'-'.repeat(80)}\n\n`)
}

/** Pack the CLI, and resolve the tarball's path. */
export const pack = async () => {
  await rm(OUT, { recursive: true, force: true })
  await mkdir(join(PACKAGE, 'dist'), { recursive: true })
  const manifest = JSON.parse(await readFile(join(CLI, 'package.json'), 'utf8'))
  const runtime = await buildRuntime()
  const { metafile } = await build({
    absWorkingDir: CLI,
    entryPoints: ['src/bin.ts'],
    outdir: join(PACKAGE, 'dist'),
    bundle: true,
    // Keeps what only `textile dev` loads out of every other command's start.
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    external: Object.keys(manifest.dependencies),
    alias: { '@textile/isolate/runtime': join(import.meta.dirname, 'shipped-runtime.ts') },
    metafile: true,
    logLevel: 'warning',
  })
  const bundled = Object.values(metafile.outputs)
    .flatMap(({ inputs }) => Object.entries(inputs))
    .flatMap(([file, { bytesInOutput }]) => (bytesInOutput > 0 ? [join(CLI, file)] : []))
  await Promise.all([
    writeFile(join(PACKAGE, 'dist/runtime.json'), JSON.stringify(runtime.modules)),
    writeFile(
      join(PACKAGE, 'THIRD_PARTY_NOTICES.txt'),
      await notices([...bundled, ...runtime.files]),
    ),
    // `private` keeps the folder in the repository, which npm can't install, from being published.
    writeFile(
      join(PACKAGE, 'package.json'),
      `${JSON.stringify({ ...manifest, private: undefined, devDependencies: undefined }, null, 2)}\n`,
    ),
    cp(join(CLI, 'types'), join(PACKAGE, 'types'), { recursive: true }),
    cp(join(CLI, 'README.md'), join(PACKAGE, 'README.md')),
    cp(LICENSE, join(PACKAGE, 'LICENSE')),
  ])
  const packed = execFileSync('npm', ['pack', '--json', '--pack-destination', OUT], {
    cwd: PACKAGE,
    encoding: 'utf8',
  })
  return { tarball: join(OUT, JSON.parse(packed)[0].filename), manifest }
}
