import { expect, it } from 'vitest'
import { servedValues } from '../src/served.ts'

const TTL_MS = 60_000

it("keeps each run's values apart, and hands them over once", () => {
  const served = servedValues(() => 0)
  served.of('run-a', TTL_MS).push('a-secret')
  served.of('run-b', TTL_MS).push('b-secret')
  served.of('run-a', TTL_MS).push('a-later')

  expect(served.take('run-a')).toEqual(['a-secret', 'a-later'])
  expect(served.take('run-a')).toEqual([])
  expect(served.take('run-b')).toEqual(['b-secret'])
})

it('forgets the values of a run whose record never asked for them, at their expiry', () => {
  let now = 0
  const served = servedValues(() => now)
  served.of('abandoned', TTL_MS).push('a-secret')

  now = TTL_MS - 1
  served.of('kept-alive', TTL_MS)
  now = TTL_MS

  expect(served.take('abandoned')).toEqual([])
})
