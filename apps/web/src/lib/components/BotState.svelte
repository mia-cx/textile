<script lang="ts">
/**
 * What Textile is doing with a bot, in words beside a dot. Running says Textile runs its shards, not that Discord
 * shows it connected.
 */
let { running, refused }: { running: boolean; refused: boolean } = $props()

const state = $derived(refused ? 'refused' : running ? 'running' : 'stopped')
const LABELS = { running: 'Running', stopped: 'Stopped', refused: 'Token refused' } as const
</script>

<span class="state" data-state={state}><span class="dot" aria-hidden="true"></span>{LABELS[state]}</span>

<style>
  .state {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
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
  [data-state="running"] .dot {
    background: var(--running);
  }
  [data-state="refused"] {
    color: var(--refused);
  }
  [data-state="refused"] .dot {
    background: var(--refused);
  }
</style>
