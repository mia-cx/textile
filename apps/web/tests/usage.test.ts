import { expect, it } from 'vitest'
import { growthOf, lineOf, scaleOf, spanOf } from '../src/lib/usage.ts'

it('scales a chart in whole round steps to just past its highest value', () => {
  expect(scaleOf([])).toEqual([0, 1])
  expect(scaleOf([0, undefined])).toEqual([0, 1])
  expect(scaleOf([3])).toEqual([0, 1, 2, 3])
  expect(scaleOf([21, 4])).toEqual([0, 10, 20, 30])
  expect(scaleOf([11_511])).toEqual([0, 5_000, 10_000, 15_000])
})

it('places days by date, across a week at least, and breaks the line where one is missing', () => {
  expect(spanOf(['2027-01-01'])).toEqual({ from: '2026-12-26', to: '2027-01-01', places: [100] })
  const days = ['2026-12-28', '2026-12-29', '2026-12-31', '2027-01-07']
  const { places } = spanOf(days)
  expect(places).toEqual([0, 10, 30, 100])
  expect(lineOf(days, places, [0, 5, 10, undefined], 10)).toBe('M0 100h0L10 50M30 0h0')
})

it('tells a day’s growth only from the day right before it', () => {
  const day = (date: string, runs?: number) => ({
    day: date,
    totals: runs === undefined ? {} : { runs },
  })
  expect(
    growthOf(
      [day('2026-12-30', 5), day('2026-12-31', 9), day('2027-01-02', 20), day('2027-01-03')],
      'runs',
    ),
  ).toEqual([undefined, 4, undefined, undefined])
})
