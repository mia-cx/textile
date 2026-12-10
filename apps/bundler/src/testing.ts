import { randomBytes } from 'node:crypto'
import { type BundlerConnection, remoteBundler } from '@textile/workflow-bundle'
import { unstable_startWorker } from 'wrangler'

const CONFIG = new URL('../wrangler.jsonc', import.meta.url).pathname

/**
 * The bundling Worker as wrangler bundles it, running in a local workerd and installing from
 * `registry`, such as a fixture registry, so tests never reach npm. `turnMs` shortens how long one
 * build holds the Worker.
 */
export const bundlerServer = async (registry: string, { turnMs }: { turnMs?: number } = {}) => {
  const secret = randomBytes(16).toString('hex')
  const worker = await unstable_startWorker({
    config: CONFIG,
    bindings: {
      BUNDLER_SECRET: { type: 'secret_text', value: secret },
      NPM_REGISTRY: { type: 'plain_text', value: registry },
      ...(turnMs !== undefined && {
        BUILD_TURN_MS: { type: 'plain_text', value: String(turnMs) },
      }),
    },
    dev: {
      persist: false,
      server: { hostname: '127.0.0.1', port: 0 },
      inspector: false,
      watch: false,
      logLevel: 'none',
    },
  })
  const connection: BundlerConnection = { url: (await worker.url).href, secret }
  return { connection, bundler: remoteBundler(connection), close: () => worker.dispose() }
}
