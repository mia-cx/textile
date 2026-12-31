<script lang="ts">
import { stateOf } from '#lib/dashboard.ts'
import type { DashboardBot } from '#lib/server/dashboard.ts'

/**
 * A bot's state in words beside a dot: Online while Discord shows every shard connected, Running while Textile runs it
 * and some aren't.
 */
let { bot }: { bot: DashboardBot } = $props()

const state = $derived(stateOf(bot))
const LABELS = {
  online: 'Online',
  running: 'Running',
  stopped: 'Stopped',
  refused: 'Token refused',
} as const
</script>

<span class="state" data-state={state}><span class="dot" aria-hidden="true"></span>{LABELS[state]}</span>

<style>
  .state {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    /* As wide as its longest words, so a change of state moves nothing beside it. */
    min-width: 7.25rem;
    color: var(--text);
    font-size: 0.9375rem;
    white-space: nowrap;
  }
  .dot {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--muted);
  }
  [data-state="online"] .dot {
    background: var(--running);
  }
  /* Not all there yet: the ring fills once it's online. */
  [data-state="running"] .dot {
    border: 1.5px solid var(--running);
    background: none;
  }
  [data-state="refused"] {
    color: var(--refused);
  }
  [data-state="refused"] .dot {
    background: var(--refused);
  }
</style>
