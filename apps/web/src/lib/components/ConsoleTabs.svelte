<script lang="ts">
/**
 * The console's row of tabs: links to sibling pages, `here` the `href` of the one showing. On a phone the row scrolls,
 * fading at an edge that hides more, with the current tab brought into view.
 */
let {
  label,
  tabs,
  here,
}: {
  label: string
  tabs: ReadonlyArray<{ readonly href: string; readonly label: string }>
  here: string
} = $props()

let row: HTMLElement
/** Whether tabs are scrolled out of sight before and after those showing, where the row fades. */
let before = $state(false)
let after = $state(false)

function measure() {
  before = row.scrollLeft > 1
  after = row.scrollLeft + row.clientWidth < row.scrollWidth - 1
}

$effect(() => {
  const current = row.querySelector<HTMLElement>(`[href="${here}"]`)
  if (current !== null)
    row.scrollLeft = current.offsetLeft - (row.clientWidth - current.offsetWidth) / 2
  measure()
})
</script>

<svelte:window onresize={measure} />

<nav class="tabs" class:before class:after aria-label={label} bind:this={row} onscroll={measure}>
  {#each tabs as tab (tab.href)}
    <a href={tab.href} aria-current={tab.href === here ? 'page' : undefined}>{tab.label}</a>
  {/each}
</nav>

<style>
  /* Under the bar, ruled off from the page; scrolls sideways on a phone rather than wrapping. */
  .tabs {
    --fade-before: 0px;
    --fade-after: 0px;
    position: relative;
    display: flex;
    gap: 0.25rem;
    padding-inline: calc(var(--console-inset) - 0.625rem);
    border-bottom: 1px solid var(--rule);
    overflow-x: auto;
    scrollbar-width: none;
    mask-image: linear-gradient(
      to right,
      transparent,
      #000 var(--fade-before),
      #000 calc(100% - var(--fade-after)),
      transparent
    );
  }
  .tabs.before {
    --fade-before: 3rem;
  }
  .tabs.after {
    --fade-after: 3rem;
  }
  .tabs a {
    position: relative;
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
    padding: 0 0.625rem;
    color: var(--muted);
    text-decoration: none;
    white-space: nowrap;
  }
  .tabs a:hover {
    color: var(--ink);
  }
  .tabs a[aria-current="page"] {
    color: var(--ink);
  }
  /* The current tab's underline sits on the rule, so selecting one shifts nothing. */
  .tabs a[aria-current="page"]::after {
    content: "";
    position: absolute;
    inset: auto 0.625rem -1px;
    height: 2px;
    background: var(--ink);
  }
</style>
