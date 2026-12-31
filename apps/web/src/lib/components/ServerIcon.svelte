<script lang="ts">
/** A Discord server's icon, or its first letter where it has none. Square, where a bot's avatar is round. */
let { name, iconUrl }: { name: string; iconUrl: string | null } = $props()
</script>

{#if iconUrl === null}
  <span class="icon" aria-hidden="true">{[...name][0]}</span>
{:else}
  <img class="icon" src={iconUrl} alt="" width="32" height="32" />
{/if}

<style>
  .icon {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: 2rem;
    border-radius: var(--radius-s);
    background: var(--sunken);
    color: var(--muted);
    font-size: 0.875rem;
    font-weight: 600;
    text-transform: uppercase;
  }
</style>
