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
</script>

<nav class="tabs" aria-label={data.bot.name ?? 'Bot'}>
  {#each TABS as tab (tab.path)}
    <a href="{base}{tab.path}" aria-current={tab.path === here ? 'page' : undefined}>{tab.label}</a>
  {/each}
</nav>

<div class="console-page">
  {#if data.bot.role !== 'manage'}
    <p class="notice" data-info>{VIEW_ONLY}</p>
  {/if}
  {@render children()}
</div>

<style>
  /* Under the bar, ruled off from the page; scrolls sideways on a phone rather than wrapping. */
  .tabs {
    display: flex;
    gap: 0.25rem;
    padding-inline: calc(var(--console-inset) - 0.625rem);
    border-bottom: 1px solid var(--rule);
    overflow-x: auto;
    scrollbar-width: none;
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
