/** What the usage page shows of the recorded days, and how its charts place them. */
import type { UsageAnswer, UsageMetric } from '#lib/server/dashboard.ts'

type Days = UsageAnswer['days']
/** A value for each recorded day, or undefined where it has none. */
export type Values = ReadonlyArray<number | undefined>

const DAY_MS = 24 * 60 * 60 * 1000
/** The fewest days a chart spans, so the first ones don't stretch across it. */
const MIN_SPAN = 6
/** How many steps a chart's scale has at most. */
const MAX_STEPS = 4

const DATE = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' })

const numbered = (day: string) => Date.parse(day) / DAY_MS
const dated = (number: number) => new Date(number * DAY_MS).toISOString().slice(0, 10)

/** A UTC date as the page shows it, such as "Jan 2". */
export const shortDate = (day: string) => DATE.format(new Date(day))

export const valuesOf = (days: Days, metric: UsageMetric): Values =>
  days.map(({ totals }) => totals[metric])

/** How much a running total grew each day: unknown unless the day before was recorded too. */
export const growthOf = (days: Days, metric: UsageMetric): Values =>
  days.map(({ day, totals }, at) => {
    const before = days[at - 1]
    const [from, to] = [before?.totals[metric], totals[metric]]
    return before !== undefined &&
      from !== undefined &&
      to !== undefined &&
      numbered(day) - numbered(before.day) === 1
      ? to - from
      : undefined
  })

/** The round numbers a chart's scale marks, from 0 to one no value is above. */
export const scaleOf = (values: Values): ReadonlyArray<number> => {
  const most = Math.max(1, ...values.map((value) => value ?? 0))
  const power = 10 ** Math.floor(Math.log10(most / MAX_STEPS))
  const step = Math.max(
    1,
    [1, 2, 5, 10].map((round) => round * power).find((round) => round * MAX_STEPS >= most) ?? most,
  )
  return Array.from({ length: Math.ceil(most / step) + 1 }, (_, n) => n * step)
}

/** Where each day sits across a chart, from 0 to 100, and the dates at its two ends. */
export const spanOf = (days: ReadonlyArray<string>) => {
  const numbers = days.map(numbered)
  const end = numbers.at(-1) ?? 0
  const start = Math.min(numbers[0] ?? 0, end - MIN_SPAN)
  return {
    from: dated(start),
    to: dated(end),
    places: numbers.map((number) => ((number - start) / (end - start)) * 100),
  }
}

/** An SVG path through the values at `places`, broken where a day or its value is missing. */
export const lineOf = (
  days: ReadonlyArray<string>,
  places: ReadonlyArray<number>,
  values: Values,
  top: number,
) =>
  values
    .map((value, at) => {
      if (value === undefined) return ''
      const [day, before] = [days[at], days[at - 1]]
      const joined =
        values[at - 1] !== undefined &&
        day !== undefined &&
        before !== undefined &&
        numbered(day) - numbered(before) === 1
      // A point with no neighbour still draws its round cap, as a dot.
      return `${joined ? 'L' : 'M'}${places[at]} ${100 - (value / top) * 100}${joined ? '' : 'h0'}`
    })
    .join('')
