<script lang="ts">
import ConsoleTabs from '#lib/components/ConsoleTabs.svelte'
import { VIEW_ONLY } from '#lib/dashboard.ts'
import { page } from '$app/state'

let { data, children } = $props()

/** The bot's tabs, by the path below its own; a workflow's page sits under Overview, where workflows are listed. */
const TABS = [
  { path: '', label: 'Overview' },
  { path: '/runs', label: 'Runs' },
  { path: '/database', label: 'Database' },
  { path: '/secrets', label: 'Secrets' },
  { path: '/deploys', label: 'Deploys' },
  { path: '/activity', label: 'Activity' },
  { path: '/settings', label: 'Settings' },
] as const

const base = $derived(`/dashboard/${data.bot.id}`)
const here = $derived.by(() => {
  const rest = page.url.pathname.slice(base.length).replace(/\/$/, '')
  return TABS.find(({ path }) => path !== '' && rest.startsWith(path))?.path ?? ''
})
</script>

<ConsoleTabs
  label={data.bot.name ?? 'Bot'}
  tabs={TABS.map(({ path, label }) => ({ href: base + path, label }))}
  here={base + here}
/>

<main class="console-page" id="content" tabindex="-1">
  {#if data.bot.role !== 'manage'}
    <p class="notice" data-info>{VIEW_ONLY}</p>
  {/if}
  {@render children()}
</main>
