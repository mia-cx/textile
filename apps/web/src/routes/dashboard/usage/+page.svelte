<script lang="ts">
import LineChart from '#lib/components/LineChart.svelte'
import { when } from '#lib/dashboard.ts'
import type { UsageMetric } from '#lib/server/dashboard.ts'
import { growthOf, shortDate, valuesOf } from '#lib/usage.ts'
import type { PageProps } from './$types'

let { data }: PageProps = $props()

const NUMBER = new Intl.NumberFormat('en')

type Labelled = ReadonlyArray<readonly [metric: UsageMetric, label: string]>

const PEOPLE: Labelled = [
  ['peopleWithAccess', 'People with access'],
  ['activeDay', 'Used an agent or the CLI today'],
  ['active7Days', 'Used an agent or the CLI in the last 7 days'],
  ['active30Days', 'Used an agent or the CLI in the last 30 days'],
  ['waitlistEntries', 'Waitlist entries, people with access included'],
]
const BOTS: Labelled = [
  ['agents', 'Connected agents and CLI sign-ins'],
  ['bots', 'Bots with a stored token'],
  ['botsKeptOnline', 'Bots kept online'],
  ['botsWithWorkflows', 'Bots with an enabled workflow'],
]
const WORKFLOWS: Labelled = [
  ['enabledWorkflows', 'Enabled workflows'],
  ['publishes', 'Revisions published today'],
  ['runs', 'Workflow runs so far'],
]

const days = $derived(data.days.map(({ day }) => day))
const series = (labelled: Labelled) =>
  labelled.map(([metric, label]) => ({ label, values: valuesOf(data.days, metric) }))
const runs = $derived(growthOf(data.days, 'runs'))

const groups = $derived([
  {
    name: 'People',
    totals: PEOPLE,
    chart: 'People who used an agent or the CLI',
    series: series([
      ['activeDay', 'That day'],
      ['active7Days', 'In the 7 days up to it'],
      ['active30Days', 'In the 30 days up to it'],
    ]),
  },
  {
    name: 'Agents and bots',
    totals: BOTS,
    chart: 'Bots',
    series: series([
      ['bots', 'With a stored token'],
      ['botsKeptOnline', 'Kept online'],
      ['botsWithWorkflows', 'With an enabled workflow'],
    ]),
  },
  {
    name: 'Workflows',
    totals: WORKFLOWS,
    chart: 'Workflow runs per day',
    series: [{ label: 'Runs that day', values: runs }],
  },
])

/** The table's columns: the totals any day has, in the words of a day that's over. */
const columns = $derived(
  [...PEOPLE, ...BOTS, ...WORKFLOWS]
    .map(([metric, label]) => ({
      label:
        metric === 'runs'
          ? 'Workflow runs that day'
          : label.replace('today', 'that day').replace(/in the last (.*)/, 'in the $1 up to it'),
      values: metric === 'runs' ? runs : valuesOf(data.days, metric),
    }))
    .filter(({ values }) => values.some((value) => value !== undefined)),
)
const newestFirst = $derived(days.map((_, at) => days.length - 1 - at))
const shownNumber = (value: number | undefined) =>
  value === undefined ? '–' : NUMBER.format(value)
</script>

<svelte:head>
  <title>Usage | Textile</title>
</svelte:head>

<main class="console-page" id="content" tabindex="-1">
  <div class="heading">
    <h1 class="console-title">Usage</h1>
    <time datetime={data.at}>{when(data.at)}</time>
  </div>

  <div class="groups">
    {#each groups as group (group.name)}
      <section class="panel" aria-label={group.name}>
        <div>
          <div class="panel-head"><h2 class="panel-title">{group.name}</h2></div>
          <dl class="totals">
            {#each group.totals as [metric, label] (metric)}
              {#if data.now[metric] !== undefined}
                <div>
                  <dt>{label}</dt>
                  <dd>{shownNumber(data.now[metric])}</dd>
                </div>
              {/if}
            {/each}
          </dl>
        </div>
        <LineChart title={group.chart} {days} series={group.series} />
      </section>
    {/each}
  </div>

  {#if days.length > 0}
    <details class="panel each">
      <summary>Each day</summary>
      <div class="scroll">
        <table class="facts">
          <thead>
            <tr>
              <th scope="col">Day</th>
              {#each columns as { label } (label)}<th scope="col">{label}</th>{/each}
            </tr>
          </thead>
          <tbody>
            {#each newestFirst as at (at)}
              <tr>
                <td class="day"><time datetime={days[at]}>{shortDate(days[at] ?? '')}</time></td>
                {#each columns as { label, values } (label)}<td data-label={label}>{shownNumber(values[at])}</td>{/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </details>
  {/if}
</main>

<style>
  .heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 1rem;
  }
  .heading time {
    color: var(--muted);
    font-size: 0.875rem;
    font-variant-numeric: tabular-nums;
  }
  .groups {
    display: grid;
    gap: 1.5rem;
    margin-top: 1.5rem;
  }
  /* Side by side, the panels share their rows, so the charts start level however many totals are above them. */
  @media (min-width: 64rem) {
    .groups {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      grid-template-rows: auto auto;
      row-gap: 0;
    }
    .groups .panel {
      display: grid;
      grid-row: span 2;
      grid-template-rows: subgrid;
    }
  }
  .totals {
    padding: 0.5rem 1rem;
  }
  .totals div {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.25rem 0;
  }
  .totals dd {
    color: var(--ink);
    font-size: 1.125rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .each {
    margin-top: 1.5rem;
  }
  .each summary {
    display: list-item;
    padding: 0.75rem 1rem;
    color: var(--ink);
    font-weight: 600;
    cursor: pointer;
  }
  .each summary:focus-visible {
    outline-offset: -2px;
  }
  .each[open] summary {
    border-bottom: 1px solid var(--rule);
  }
  .scroll {
    overflow-x: auto;
  }
  .each th {
    min-width: 5.5rem;
    vertical-align: bottom;
    white-space: normal;
  }
  .each td {
    font-variant-numeric: tabular-nums;
  }
  .day {
    color: var(--ink);
    font-weight: 550;
  }
</style>
