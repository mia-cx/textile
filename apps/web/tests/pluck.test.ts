import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { advance } from '../src/lib/threads/clock.ts'
import { listen, ring, SLOT } from '../src/lib/threads/pluck.ts'

/** The page's listeners, by event, as `listen` adds them. */
const listeners = new Map<string, (event: object) => void>()

// One clock for the file: the module keeps when it last heard from the pointer.
beforeAll(() => {
  vi.useFakeTimers()
  vi.stubGlobal('addEventListener', (type: string, listener: (event: object) => void) =>
    listeners.set(type, listener),
  )
  vi.stubGlobal('removeEventListener', (type: string) => listeners.delete(type))
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.stubGlobal('Element', class {})
})
beforeEach(() => {
  vi.advanceTimersByTime(10_000)
  ring.fill(0)
})
afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** A pointer moving 60px to the right from (`x`, `y`), a move every 10ms, while the threads animate. */
const sweep = (pointerId: number, pointerType: string, x: number, y: number) => {
  for (let step = 0; step <= 6; step++) {
    vi.advanceTimersByTime(10)
    advance(performance.now())
    listeners.get('pointermove')?.({
      pointerId,
      pointerType,
      pageX: x + step * 10,
      pageY: y,
      timeStamp: performance.now(),
      target: null,
    })
  }
}
/** The height each gust ran along, from its start to its end. */
const gusts = () =>
  Array.from({ length: ring.length / SLOT }, (_, k) => [...ring.slice(k * SLOT, k * SLOT + 5)])
    .filter(([, , , , pull]) => pull !== 0)
    .map(([, from, , to]) => [from, to])

// Proves the threads never blow along a line no pointer took, between two places it was seen.
it.each([
  ['the pointer came back to the page after its threads were gone', 1, 'mouse', true],
  ['a pen takes over from the mouse', 2, 'pen', false],
])('blows no gust across the page when %s', (_, pointerId, pointerType, left) => {
  let stop = listen()
  sweep(1, 'mouse', 100, 100)
  if (left) {
    stop()
    stop = listen()
  }
  sweep(pointerId, pointerType, 600, 500)
  stop()
  expect(gusts()).toContainEqual([100, 100])
  expect(gusts()).toContainEqual([500, 500])
  expect(gusts()).not.toContainEqual([100, 500])
})
