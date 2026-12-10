import { expect, it } from 'vitest'
import { routeSlots } from '../src/slots.ts'

const LIMIT = 2
const TTL_MS = 15_000

it('admits up to its limit, and admits again once a request releases its slot', () => {
  const slots = routeSlots(() => 0)
  const first = slots.admit(LIMIT, TTL_MS)
  expect(slots.admit(LIMIT, TTL_MS)).toBeDefined()
  expect(slots.admit(LIMIT, TTL_MS)).toBeUndefined()

  slots.release(first ?? '')

  expect(slots.admit(LIMIT, TTL_MS)).toBeDefined()
})

it('takes back the slots of requests whose release never came, once their deadline passes', () => {
  let now = 0
  const slots = routeSlots(() => now)
  // Both callers hang up, so neither request releases its slot.
  slots.admit(LIMIT, TTL_MS)
  slots.admit(LIMIT, TTL_MS)

  now = TTL_MS - 1
  expect(slots.admit(LIMIT, TTL_MS)).toBeUndefined()
  now = TTL_MS
  expect(slots.admit(LIMIT, TTL_MS)).toBeDefined()
})

it('ignores a late release of a lease that already expired', () => {
  let now = 0
  const slots = routeSlots(() => now)
  const stale = slots.admit(1, TTL_MS) ?? ''
  now = TTL_MS
  const fresh = slots.admit(1, TTL_MS)

  slots.release(stale)

  expect(fresh).toBeDefined()
  expect(slots.admit(1, TTL_MS)).toBeUndefined()
})
