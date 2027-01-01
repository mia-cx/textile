<script lang="ts">
import type { Fact } from '#lib/dashboard.ts'

/** What a workflow does and may use, or the most a trusted repository's may, a line for each kind. */
let { label, facts }: { label: string; facts: ReadonlyArray<Fact> } = $props()
</script>

{#if facts.length > 0}
  <dl aria-label={label}>
    {#each facts as [kind, listed] (kind)}
      <div>
        <dt>{kind}</dt>
        <dd>{listed}</dd>
      </div>
    {/each}
  </dl>
{/if}

<style>
  dl {
    display: grid;
    gap: 0.125rem;
    font-size: 0.875rem;
  }
  div {
    display: flex;
    align-items: baseline;
    gap: 0.75rem;
  }
  dt {
    flex: none;
    width: 5.5rem;
    color: var(--muted);
  }
  dd {
    min-width: 0;
    color: var(--ink);
    font-family: var(--font-code);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }
</style>
