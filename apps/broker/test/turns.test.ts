import { afterEach, expect, it, vi } from 'vitest'
import { botTurns } from '../src/turns.ts'

const HOLD_MS = 60_000

afterEach(() => {
  vi.useRealTimers()
})

it('gives each queue to one caller at a time, in order, and other queues at once', async () => {
  const turns = botTurns()
  const order: string[] = []
  const first = await turns.take('script', HOLD_MS)
  const second = turns.take('script', HOLD_MS).then((end) => {
    order.push('second')
    return end
  })
  const third = turns.take('script', HOLD_MS).then((end) => {
    order.push('third')
    return end
  })
  // Another queue, such as publish probes, doesn't wait on scripts.
  ;(await turns.take('publish', HOLD_MS))()

  await Promise.resolve()
  expect(order).toEqual([])
  first()
  ;(await second)()
  ;(await third)()

  expect(order).toEqual(['second', 'third'])
})

it('ends a turn its caller never ended once its hold is up', async () => {
  vi.useFakeTimers()
  const turns = botTurns()
  await turns.take('script', HOLD_MS)
  let next = false
  const waiting = turns.take('script', HOLD_MS).then((end) => {
    next = true
    return end
  })

  await vi.advanceTimersByTimeAsync(HOLD_MS - 1)
  expect(next).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(next).toBe(true)
  ;(await waiting)()
})
