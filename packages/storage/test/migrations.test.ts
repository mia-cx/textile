import { connectStorage } from '@discord-mcp/storage'
import { postgresTestDatabase } from '@discord-mcp/storage/testing'
import { afterAll, expect, it } from 'vitest'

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
