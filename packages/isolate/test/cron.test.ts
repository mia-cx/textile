import { describe, expect, it } from 'vitest'
import { matches, parseCron } from '../src/cron.ts'

const parsed = (expression: string) => {
  const schedule = parseCron(expression)
  if ('reason' in schedule) throw new Error(schedule.reason)
  return schedule
}

describe('cron', () => {
  it.each([
    '0,,30 * * * *',
    ',30 * * * *',
    '-5 * * * *',
    '0x1 * * * *',
    '1e1 * * * *',
    '5- * * * *',
  ])('rejects %s', (expression) => {
    expect(parseCron(expression)).toMatchObject({ reason: expect.any(String) })
  })

  it('narrows the weekday by a day of month written with *, as cron does', () => {
    // 2026-11-02 is a Monday with an even date; 2026-11-09 a Monday with an odd one.
    const mondays = parsed('0 0 */2 * 1')
    expect(matches(mondays, new Date('2026-11-02T00:00Z'))).toBe(false)
    expect(matches(mondays, new Date('2026-11-09T00:00Z'))).toBe(true)
    expect(matches(mondays, new Date('2026-11-03T00:00Z'))).toBe(false)
    expect(matches(parsed('0 0 */1 * 1'), new Date('2026-11-03T00:00Z'))).toBe(false)
  })

  it('fires on either day when both day fields name days', () => {
    const either = parsed('0 0 1,15 * 1')
    expect(matches(either, new Date('2026-11-01T00:00Z'))).toBe(true)
    expect(matches(either, new Date('2026-11-02T00:00Z'))).toBe(true)
    expect(matches(either, new Date('2026-11-03T00:00Z'))).toBe(false)
  })
})
