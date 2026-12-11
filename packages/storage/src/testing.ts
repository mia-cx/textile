import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { unstable_splitSqlQuery, unstable_startWorker } from 'wrangler'
import { connectStorage, type Storage, type StorageConnection } from './index.ts'
import { decode, encode } from './wire.ts'

const CONFIG = new URL('../wrangler.jsonc', import.meta.url).pathname
const MIGRATIONS = new URL('../migrations/', import.meta.url)

/** The storage Durable Object's namespace, as far as `state` below calls it. */
interface StateNamespace {
  idFromName(name: string): unknown
  get(id: unknown): { fetch(url: string, init: RequestInit): Promise<Response> }
}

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
  // Typed by the two methods used here: Miniflare's own type comes from
  // `@cloudflare/workers-types`, an optional peer that a partial install (a deploy job's
  // `pnpm install --filter`) leaves out, which turns `get` into a type error there.
  const states = (await mf.getDurableObjectNamespace('STATE')) as unknown as StateNamespace
  return {
    connection,
    connect: () => connectStorage(connection),
    /**
     * Calls one of the Durable Object's own methods, as the Worker does between its D1 writes, so
     * a test can run a step of a storage call late.
     */
    state: async (method: string, ...args: unknown[]): Promise<unknown> => {
      const response = await states
        .get(states.idFromName('state'))
        .fetch('https://state/rpc', { method: 'POST', body: encode({ method, args }) })
      return (decode(await response.text()) as { result: unknown }).result
    },
    /**
     * Runs SQL on the Worker's D1, so a test can set up a row no storage call writes anymore, or
     * read rows no storage call returns, which it resolves with.
     */
    sql: async (query: string, ...bindings: ReadonlyArray<string | number>) =>
      (
        await db
          .prepare(query)
          .bind(...bindings)
          .all<Record<string, unknown>>()
      ).results,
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
