<script lang="ts">
import { onMount } from 'svelte'
import Trefoil from '$lib/threads/Trefoil.svelte'
import { MARK, type MarkCord } from '$lib/threads/trefoil'
import { GLYPHS, glyphCord } from './glyph'

/**
 * An icon drawn in the mark's cord, in development only, for the Textile server's resource pages. `?icon=` picks one of
 * `GLYPHS`, `?size=` sets the square in CSS px, `?band=` the cord's half-width and `?fill=` how much of the square the
 * icon spans, both as shares. Shoot it still, as `pnpm logo` shoots the mark.
 */
const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
const size = Number(params.get('size') ?? 1024)
const mark = {
  ...MARK,
  band: Number(params.get('band') ?? 0.03),
  intensity: Number(params.get('intensity') ?? MARK.intensity),
}
const strokes = GLYPHS[params.get('icon') ?? 'rules'] ?? []
let route = $state.raw<MarkCord>()
let stage: HTMLDivElement

onMount(() => {
  route = glyphCord(size, mark, strokes, Number(params.get('fill') ?? 0.7))
  for (
    let node: Element | null = stage;
    node && node !== document.documentElement;
    node = node.parentElement
  )
    for (const sibling of node.parentElement?.children ?? [])
      if (sibling !== node && sibling instanceof HTMLElement) sibling.style.display = 'none'
})
</script>

<svelte:head><title>Glyph study</title><meta name="robots" content="noindex" /></svelte:head>

<div bind:this={stage} class="stage" data-scheme="dark">
  {#if route}<Trefoil {size} {mark} still {route} />{/if}
</div>

<style>
  .stage {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: grid;
    place-items: center;
    background: var(--paper);
  }
</style>
