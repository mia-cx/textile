import { expect, it, vi } from 'vitest'

// The draw repeats itself, as it does once in about twelve thousand pairs.
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>()
  const draws = [25_101, 25_101, 25_102]
  return { ...crypto, randomInt: () => draws.shift() ?? crypto.randomInt(20_000, 32_000) }
})

const { reservedPort } = await import('./support/ports.ts')

it('never hands out one port twice', async () => {
  expect(await reservedPort()).toBe(25_101)
  expect(await reservedPort()).toBe(25_102)
})
