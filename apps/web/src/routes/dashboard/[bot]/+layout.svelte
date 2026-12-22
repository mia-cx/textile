<script lang="ts">
import { page } from '$app/state'
import { VIEW_ONLY } from '$lib/dashboard'

let { data, children } = $props()

/** The bot's tabs, by the path below its own; a workflow's page sits under Overview, where workflows are listed. */
const TABS = [
  { path: '', label: 'Overview' },
  { path: '/runs', label: 'Runs' },
  { path: '/database', label: 'Database' },
  { path: '/secrets', label: 'Secrets' },
  { path: '/activity', label: 'Activity' },
  { path: '/settings', label: 'Settings' },
] as const

const base = $derived(`/dashboard/${data.bot.id}`)
const here = $derived.by(() => {
  const rest = page.url.pathname.slice(base.length).replace(/\/$/, '')
  return TABS.find(({ path }) => path !== '' && rest.startsWith(path))?.path ?? ''
})

let tabs: HTMLElement
/** Whether tabs are scrolled out of sight before and after those showing, where the row fades. */
let before = $state(false)
let after = $state(false)

function measure() {
  before = tabs.scrollLeft > 1
  after = tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 1
}

// On a phone the row scrolls, so the current tab is brought into it.
$effect(() => {
  const current = tabs.querySelector<HTMLElement>(`[href="${base}${here}"]`)
  if (current !== null)
    tabs.scrollLeft = current.offsetLeft - (tabs.clientWidth - current.offsetWidth) / 2
  measure()
})
</script>

<svelte:window onresize={measure} />

<nav
  class="tabs"
  class:before
  class:after
  aria-label={data.bot.name ?? 'Bot'}
  bind:this={tabs}
  onscroll={measure}
>
  {#each TABS as tab (tab.path)}
    <a href="{base}{tab.path}" aria-current={tab.path === here ? 'page' : undefined}>{tab.label}</a>
  {/each}
</nav>

<main class="console-page" id="content" tabindex="-1">
  {#if data.bot.role !== 'manage'}
    <p class="notice" data-info>{VIEW_ONLY}</p>
  {/if}
  {@render children()}
</main>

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
