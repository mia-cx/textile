import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { unstable_splitSqlQuery, unstable_startWorker } from 'wrangler'
import { connectStorage, type Storage, type StorageConnection } from './index.ts'

const CONFIG = new URL('../wrangler.jsonc', import.meta.url).pathname
const MIGRATIONS = new URL('../migrations/', import.meta.url)

/**
 * The storage Worker as wrangler bundles it, running in a local workerd with an empty D1 and
 * Durable Object, as staging runs it. Bot hosts in other processes reach it at `connection`.
 */
export const storageServer = async () => {
  const secret = randomBytes(16).toString('hex')
  const worker = await unstable_startWorker({
    config: CONFIG,
    bindings: { STORAGE_SECRET: { type: 'secret_text', value: secret } },
    dev: {
      persist: false,
      server: { hostname: '127.0.0.1', port: 0 },
      inspector: false,
      watch: false,
      logLevel: 'none',
    },
  })
  // Wrangler starts Miniflare, which holds the D1, as the first request comes in.
  await worker.fetch('http://storage/')
  const mf = worker.raw.runtimes.find((runtime) => runtime.mf !== undefined)?.mf
  if (mf === undefined) throw new Error('The storage Worker is not running locally')
  const db = await mf.getD1Database('DB')
  for (const migration of (await readdir(MIGRATIONS)).sort())
    for (const statement of unstable_splitSqlQuery(
      await readFile(new URL(migration, MIGRATIONS), 'utf8'),
    ))
      await db.prepare(statement).run()
  const connection: StorageConnection = { url: (await worker.url).href, secret }
  return {
    connection,
    connect: () => connectStorage(connection),
    close: () => worker.dispose(),
  }
}

/** A fresh, empty storage Worker for tests, which its connection's `close` stops. */
export const inMemoryStorage = async (): Promise<Storage> => {
  const server = await storageServer()
  const storage = await server.connect()
  return {
    ...storage,
    close: async () => {
      await storage.close()
      await server.close()
    },
  }
}
