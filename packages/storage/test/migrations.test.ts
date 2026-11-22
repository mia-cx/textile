import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import { connectStorage } from '@discord-mcp/storage'
import { postgresTestDatabase } from '@discord-mcp/storage/testing'
import { Client } from 'pg'
import { afterAll, expect, it, vi } from 'vitest'

const database = await postgresTestDatabase()
afterAll(() => database?.drop())

it.skipIf(database === undefined)(
  'migrates an empty database when several bot hosts start at once',
  async () => {
    if (database === undefined) return
    const started = await Promise.allSettled(
      Array.from({ length: 4 }, () => connectStorage(database.url, () => {})),
    )
    for (const result of started) if (result.status === 'fulfilled') await result.value.close()
    expect(started.map(({ status }) => status)).toEqual(Array(4).fill('fulfilled'))
  },
)

it.skipIf(database === undefined)(
  'fails startup, rather than the process, when Postgres drops it while it waits to migrate',
  async () => {
    if (database === undefined) return
    // Another host is migrating.
    const other = new Client({ connectionString: database.url })
    await other.connect()
    await other.query("select pg_advisory_lock(hashtextextended('textile:migrations', 0))")
    // The network between this host and Postgres, which the test cuts without a word from Postgres.
    const sockets = new Set<Socket>()
    const target = new URL(database.url)
    const proxy = createServer((socket) => {
      const upstream = connect(Number(target.port || 5432), target.hostname)
      for (const end of [socket, upstream]) {
        sockets.add(end)
        end.on('error', () => {})
      }
      socket.pipe(upstream).pipe(socket)
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const through = new URL(database.url)
    through.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`
    try {
      const starting = connectStorage(through.href, () => {})
      await vi.waitFor(async () =>
        expect(
          (
            await other.query(
              `select pid from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'`,
            )
          ).rows,
        ).toHaveLength(1),
      )
      for (const socket of sockets) socket.destroy()
      await expect(starting).rejects.toThrow('Could not connect to Postgres or apply migrations')
    } finally {
      proxy.close()
      await other.end()
    }
  },
)
