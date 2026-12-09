// Repins staging's images in a checkout of mia-cx/yggdrasil-spec.
//
//   node staging-pins.mjs <manifest-dir> ghcr.io/mia-cx/textile/server@sha256:<hex> ...
//
// Rewrites every `<image>@sha256:<hex>` in the directory's YAML files to the given digest and
// prints the files it changed. An image that no manifest pins fails the run, so a reorganised
// ygg stops the bump instead of silently leaving staging behind.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pinnedRef = /^([a-z0-9.-]+(?:\/[a-z0-9._-]+)+)@(sha256:[a-f0-9]{64})$/

const escapeRegExp = (text) => text.replaceAll(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/** Parses `<image>@sha256:<hex>`, refusing anything that isn't one exact digest pin. */
export const parsePin = (ref) => {
  const match = pinnedRef.exec(ref)
  if (!match) throw new Error(`Not an image pinned by digest: ${ref}`)
  return { image: match[1], digest: match[2] }
}

/** The manifest with each pin's image moved to its digest. Returns the images it found. */
export const repin = (manifest, pins) => {
  const found = new Set()
  let text = manifest
  for (const { image, digest } of pins) {
    const pattern = new RegExp(`${escapeRegExp(image)}@sha256:[a-f0-9]{64}(?![a-f0-9])`, 'g')
    text = text.replace(pattern, () => {
      found.add(image)
      return `${image}@${digest}`
    })
  }
  return { text, found }
}

/** Repins every YAML file in `directory`; returns the files whose content changed. */
export const repinDirectory = (directory, pins) => {
  const changed = []
  const found = new Set()
  for (const name of readdirSync(directory).sort()) {
    if (!/\.ya?ml$/.test(name)) continue
    const path = join(directory, name)
    const before = readFileSync(path, 'utf8')
    const result = repin(before, pins)
    for (const image of result.found) found.add(image)
    if (result.text === before) continue
    writeFileSync(path, result.text)
    changed.push(name)
  }
  const missing = pins.filter(({ image }) => !found.has(image)).map(({ image }) => image)
  if (missing.length > 0) throw new Error(`No manifest in ${directory} pins ${missing.join(', ')}`)
  return changed
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, ...refs] = process.argv.slice(2)
  if (!directory || refs.length === 0)
    throw new Error('staging-pins needs a manifest directory and at least one pinned image')
  for (const name of repinDirectory(directory, refs.map(parsePin)))
    process.stdout.write(`${name}\n`)
}
