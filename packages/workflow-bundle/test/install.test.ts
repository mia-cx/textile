import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import * as esbuild from 'esbuild'
import { afterAll, expect, it } from 'vitest'
import { makeBundler } from '../src/bundle.ts'

/** A package tarball whose package.json is not JSON. */
const dir = await mkdtemp(join(tmpdir(), 'textile-install-'))
await mkdir(join(dir, 'package'))
await writeFile(join(dir, 'package', 'package.json'), '{ not json')
execFileSync('tar', ['-czf', 'malformed.tgz', 'package'], { cwd: dir })
const malformed = await readFile(join(dir, 'malformed.tgz'))

/** A tarball whose one file claims a negative size. */
const header = Buffer.alloc(512)
header.write('package/index.js')
header.write('-1000', 124)
header.write('0', 156)
const negative = gzipSync(header)

/**
 * One tarball is missing, two are malformed, and the last never finishes downloading. The failing
 * ones answer only once the stalled download has begun, which gives `stalled` its `closed`.
 */
let stalled = Promise.withResolvers<{ readonly closed: Promise<void> }>()
const registry = createServer((request, response) => {
  if (request.url === '/stalled/-/stalled-1.0.0.tgz') {
    stalled.resolve({ closed: new Promise((closed) => response.on('close', closed)) })
    return
  }
  stalled.promise.then(() => {
    if (request.url === '/missing/-/missing-1.0.0.tgz') response.writeHead(404).end()
    if (request.url === '/malformed/-/malformed-1.0.0.tgz') response.end(malformed)
    if (request.url === '/negative/-/negative-1.0.0.tgz') response.end(negative)
  })
})
await new Promise<void>((listening) => registry.listen(0, '127.0.0.1', listening))
const url = `http://127.0.0.1:${(registry.address() as { port: number }).port}/`
afterAll(async () => {
  registry.closeAllConnections()
  registry.close()
  await rm(dir, { recursive: true, force: true })
})

const entry = (name: string, integrity = 'sha512-AAAA') => ({
  version: '1.0.0',
  resolved: `${url}${name}/-/${name}-1.0.0.tgz`,
  integrity,
})

it.each([
  [
    'a missing tarball',
    'missing',
    entry('missing'),
    /^node_modules\/missing: the registry answered 404\.$/,
  ],
  [
    'a malformed package.json',
    'malformed',
    entry('malformed', `sha512-${createHash('sha512').update(malformed).digest('base64')}`),
    /^node_modules\/malformed: its package\.json is not valid JSON\.$/,
  ],
  [
    'a file of negative size',
    'negative',
    entry('negative', `sha512-${createHash('sha512').update(negative).digest('base64')}`),
    /^node_modules\/negative: a file in its tarball has no valid size\.$/,
  ],
])(
  'names %s at once, and cancels a stalled download',
  async (_, name, failing, issue) => {
    stalled = Promise.withResolvers()
    const bundle = makeBundler(esbuild, url)
    const lockfile = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { [name]: '1.0.0', stalled: '1.0.0' } },
        [`node_modules/${name}`]: failing,
        'node_modules/stalled': entry('stalled'),
      },
    })

    const failure = bundle({
      source: `import '${name}'`,
      dependencies: { [name]: '1.0.0', stalled: '1.0.0' },
      lockfile,
    })

    await expect(failure).rejects.toMatchObject({
      message: 'The dependencies could not be installed.',
      issues: [expect.stringMatching(issue)],
    })
    // Closed by the install itself, not by teardown.
    await (await stalled.promise).closed
  },
  10_000,
)
