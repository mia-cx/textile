<script lang="ts">
import { described, when } from '#lib/dashboard.ts'
import type { PageProps } from './$types'

let { data }: PageProps = $props()
</script>

<svelte:head>
  <title>Activity | {data.bot.name ?? 'Unnamed bot'} | Textile</title>
</svelte:head>

<h1 class="console-title">Activity</h1>
<p class="console-lede">
  The newest changes to the bot, and whether an agent or the dashboard made each. They name what they touched, never a
  value.
</p>

<section class="panel" aria-label="Activity">
  {#if data.changes.length === 0}
    <p class="panel-empty">No changes yet.</p>
  {:else}
    <ul>
      {#each data.changes as change, at (at)}
        <li>
          <span>{described(change, data.viewer)}</span>
          <time class="at" datetime={change.at}>{when(change.at)}</time>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .panel {
    margin-top: 1.5rem;
  }
  li {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.25rem 1rem;
    padding: 0.625rem 1rem;
    border-bottom: 1px solid var(--rule);
  }
  li:last-child {
    border-bottom: none;
  }
  .at {
    color: var(--muted);
    font-size: 0.8125rem;
    white-space: nowrap;
  }
</style>
