<script lang="ts">
import { onMount } from 'svelte'
import type { Field } from '#lib/threads/geometry.ts'
import ThreadField from '#lib/threads/ThreadField.svelte'

/**
 * Textile's social banner, in development only: `pnpm logo` captures it into static/icons/banner.png. The hero's threads
 * stream in from the left edge and gather toward the right behind the headline and subline, shaded there so they read;
 * they braid only past the right edge, so the banner shows loose threads alone. `?w=` and `?h=` set its size in CSS px;
 * the copy scales with the height, or with the width where the banner is less than 3:1 (the 1200×630 social card).
 */
const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
const width = Number(params.get('w') ?? 1500)
const height = Number(params.get('h') ?? 500)

let stage: HTMLDivElement
let copy = $state<HTMLElement>()

/** The braid's radius at its end: thinner than the page's cord, so the threads narrow onto it gently. */
const CORD = 7
/**
 * Where the spine ends, past the right edge as a share of the banner's width, and where along it the threads gather,
 * curl, and are whole: they start to gather in view, and curl and braid only off it, so the banner shows loose threads
 * alone.
 */
const END = 1.5
const BRAID = [0.45, 0.75, 0.9] as const
function banner(box: { width: number; height: number }): Field {
  const origin = stage?.getBoundingClientRect()
  const text = copy
    ? [...copy.children].map((element) => {
        const r = element.getBoundingClientRect()
        const [x, y] = [origin?.left ?? 0, origin?.top ?? 0]
        return [r.left - x, r.top - y, r.right - x, r.bottom - y] as const
      })
    : []
  return {
    start: [-box.width * 0.06, box.height * 0.5],
    control: [box.width * ((END - 0.06) / 2), box.height * 0.5],
    end: [box.width * END, box.height * 0.5],
    spread: box.height * 0.62,
    cord: CORD,
    count: 520,
    intensity: 0.75,
    braid: BRAID,
    labels: [],
    text,
  }
}

onMount(() => {
  // As the trefoil study does: nothing but the stage on the page.
  for (
    let node: Element | null = stage;
    node && node !== document.documentElement;
    node = node.parentElement
  )
    for (const sibling of node.parentElement?.children ?? [])
      if (sibling !== node && sibling instanceof HTMLElement) sibling.style.display = 'none'
})
</script>

<svelte:head><title>Banner study</title><meta name="robots" content="noindex" /></svelte:head>

<div
  bind:this={stage}
  class="stage"
  data-scheme="dark"
  style:width="{width}px"
  style:height="{height}px"
  style:--banner-height="{height}px"
  style:--banner-width="{width}px"
>
  <ThreadField layout={banner} />
  <div bind:this={copy} class="copy">
    <p class="headline">Discord bots for AI agents</p>
    <p class="lede">Host your Discord bot and manage it over MCP, with no server to run.</p>
  </div>
</div>

<style>
  .stage {
    position: fixed;
    inset: 0 auto auto 0;
    z-index: 100;
    display: grid;
    align-items: center;
    overflow: hidden;
    background: var(--paper);
    color: var(--ink);
  }
  .stage :global(.field) {
    position: absolute;
    inset: 0;
  }
  .copy {
    position: relative;
    z-index: 1;
    justify-self: end;
    width: 44%;
    margin-right: 6%;
  }
  /* As in the hero: a soft shade of ink behind the copy, so it reads first over the threads fanning in behind it. */
  .copy::before {
    content: '';
    position: absolute;
    inset: -30% -12% -30% -16%;
    z-index: -1;
    background: radial-gradient(
      closest-side,
      color-mix(in srgb, var(--paper) 82%, transparent),
      color-mix(in srgb, var(--paper) 70%, transparent) 60%,
      color-mix(in srgb, var(--paper) 40%, transparent) 82%,
      transparent
    );
  }
  .lede {
    text-shadow:
      0 0 1.5rem var(--paper),
      0 0 0.5rem var(--paper);
  }
  .headline {
    max-width: 6em;
    font-size: min(var(--banner-height) * 0.2, var(--banner-width) * 0.2 / 3);
    font-weight: 600;
    line-height: 0.98;
    letter-spacing: -0.045em;
  }
  .lede {
    margin-top: 0.9em;
    max-width: 24em;
    font-size: min(var(--banner-height) * 0.05, var(--banner-width) * 0.05 / 3);
    line-height: 1.35;
    letter-spacing: -0.01em;
  }
</style>
