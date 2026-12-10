import { createServer } from 'node:http'
import * as esbuild from 'esbuild'
import { afterAll, expect, it } from 'vitest'
import { makeBundler } from '../src/bundle.ts'

// One tarball is missing and the other never finishes downloading.
const registry = createServer((request, response) => {
  if (request.url === '/missing/-/missing-1.0.0.tgz') response.writeHead(404).end()
})
await new Promise<void>((listening) => registry.listen(0, '127.0.0.1', listening))
const url = `http://127.0.0.1:${(registry.address() as { port: number }).port}/`
afterAll(() => {
  registry.closeAllConnections()
  registry.close()
})

it('names the package that failed to download, without waiting on the others', async () => {
  const entry = (name: string) => ({
    version: '1.0.0',
    resolved: `${url}${name}/-/${name}-1.0.0.tgz`,
    integrity: 'sha512-AAAA',
  })
  const lockfile = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { missing: '1.0.0', stalled: '1.0.0' } },
      'node_modules/missing': entry('missing'),
      'node_modules/stalled': entry('stalled'),
    },
  })

  const bundle = makeBundler(esbuild, url)

  const failure = bundle({
    source: "import 'missing'",
    dependencies: { missing: '1.0.0', stalled: '1.0.0' },
    lockfile,
  })

  await expect(failure).rejects.toMatchObject({
    message: 'The dependencies could not be installed.',
    issues: ['node_modules/missing: the registry answered 404.'],
  })
}, 10_000)
