<script lang="ts">
import { lineOf, scaleOf, shortDate, spanOf, type Values } from '#lib/usage.ts'

/**
 * Up to three lines over the recorded `days`, on one scale from 0. The key under them gives each line's value on the
 * newest day, or on the one pointed at.
 */
let {
  title,
  days,
  series,
}: {
  title: string
  days: ReadonlyArray<string>
  series: ReadonlyArray<{ readonly label: string; readonly values: Values }>
} = $props()

const NUMBER = new Intl.NumberFormat('en')
const TICK = new Intl.NumberFormat('en', { notation: 'compact' })

const id = $props.id()
const span = $derived(spanOf(days))
const scale = $derived(scaleOf(series.flatMap(({ values }) => values)))
const top = $derived(scale.at(-1) ?? 1)
const empty = $derived(series.every(({ values }) => values.every((value) => value === undefined)))

let pointed = $state<number>()
const shown = $derived(pointed ?? days.length - 1)

/** Show the day nearest the pointer. */
function point({ clientX, currentTarget }: PointerEvent & { currentTarget: HTMLElement }) {
  const { left, width } = currentTarget.getBoundingClientRect()
  const at = ((clientX - left) / width) * 100
  const distances = span.places.map((place) => Math.abs(place - at))
  pointed = empty ? undefined : distances.indexOf(Math.min(...distances))
}
</script>

<figure class="chart" aria-labelledby={id}>
  <figcaption class="head">
    <h3 class="title" {id}>{title}</h3>
    {#if !empty}<time datetime={days[shown]}>{shortDate(days[shown] ?? '')}</time>{/if}
  </figcaption>
  <div class="plot">
    {#each empty ? [0] : scale as tick (tick)}
      <span class="tick" style:bottom="{(tick / top) * 100}%">{TICK.format(tick)}</span>
    {/each}
    <!-- Decoration for a pointer: the key and the page's table hold the same numbers. -->
    <div class="lines" role="presentation" onpointermove={point} onpointerdown={point} onpointerleave={() => (pointed = undefined)}>
      {#if empty}
        <p class="none">No data yet</p>
      {:else}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {#if pointed !== undefined}
            <path class="pointer" d="M{span.places[shown]} 0V100" />
          {/if}
          {#each series as { label, values }, at (label)}
            {@const value = values[shown]}
            <g style:stroke="var(--series-{at + 1})">
              <path class="line" d={lineOf(days, span.places, values, top)} />
              {#if value !== undefined}
                {@const dot = `M${span.places[shown]} ${100 - (value / top) * 100}h0`}
                <path class="ring" d={dot} />
                <path class="dot" d={dot} />
              {/if}
            </g>
          {/each}
        </svg>
      {/if}
    </div>
  </div>
  <div class="ends">
    {#if !empty}
      <span>{shortDate(span.from)}</span>
      <span>{shortDate(span.to)}</span>
    {/if}
  </div>
  <dl class="key">
    {#each series as { label, values }, at (label)}
      <div>
        <dt><span class="swatch" style:background="var(--series-{at + 1})"></span>{label}</dt>
        <dd>{values[shown] === undefined ? '–' : NUMBER.format(values[shown] ?? 0)}</dd>
      </div>
    {/each}
  </dl>
</figure>

<style>
  .chart {
    --scale: 2.5rem;
    padding: 1rem;
    border-top: 1px solid var(--rule);
  }
  .head {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
  }
  .title {
    color: var(--ink);
    font-size: 0.875rem;
    font-weight: 550;
    letter-spacing: normal;
    line-height: 1.5;
  }
  .head time,
  .tick,
  .ends {
    color: var(--muted);
    font-size: 0.8125rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .plot {
    position: relative;
    height: 9rem;
    margin: 1rem 0.375rem 0 var(--scale);
  }
  /* Each number and its rule across the plot. */
  .tick {
    position: absolute;
    right: 0;
    left: calc(-1 * var(--scale));
    height: 0;
    border-bottom: 1px solid var(--rule);
    border-image: linear-gradient(to right, transparent var(--scale), var(--rule) var(--scale)) 1;
    line-height: 0;
  }
  .lines {
    position: absolute;
    inset: 0;
    touch-action: pan-y;
  }
  svg {
    width: 100%;
    height: 100%;
    overflow: visible;
    fill: none;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  svg path {
    vector-effect: non-scaling-stroke;
  }
  .line {
    stroke-width: 2px;
  }
  .pointer {
    stroke: var(--rule-strong);
    stroke-width: 1px;
  }
  .ring {
    stroke: var(--surface);
    stroke-width: 12px;
  }
  .dot {
    stroke-width: 8px;
  }
  .none {
    display: grid;
    height: 100%;
    place-items: center;
    color: var(--muted);
  }
  .ends {
    display: flex;
    justify-content: space-between;
    min-height: 1.25rem;
    margin: 0.5rem 0.375rem 0 var(--scale);
  }
  .key {
    margin-top: 0.75rem;
    font-size: 0.875rem;
  }
  .key div {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
  }
  .key dt {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .key dd {
    color: var(--ink);
    font-weight: 550;
    font-variant-numeric: tabular-nums;
  }
  .swatch {
    width: 0.875rem;
    height: 2px;
    border-radius: 1px;
  }
</style>
