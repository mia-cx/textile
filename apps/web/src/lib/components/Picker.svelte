<script lang="ts">
import type { OptionGroup } from '#lib/settings.ts'

/**
 * Several of a server's roles or channels, picked from a list in a dialog. The dialog is a popover inside the form, so
 * picking works without JavaScript; with it, the button names what is picked as it changes.
 */
let {
  id,
  name,
  label,
  describedby,
  held,
  groups,
}: {
  id: string
  /** What the form calls each one picked. */
  name: string
  label: string
  describedby: string
  held: ReadonlyArray<string>
  groups: ReadonlyArray<OptionGroup>
} = $props()

// Each mount starts from what is held; the page mounts it again once a change is saved.
// svelte-ignore state_referenced_locally
let picked = $state([...held])

const names = $derived(
  groups
    .flatMap(({ options }) => options)
    .filter((option) => picked.includes(option.id))
    .map((option) => option.name)
    .join(', '),
)
</script>

<button type="button" class="input opener" {id} popovertarget="{id}-list" aria-describedby={describedby} aria-label="{label}: {names || 'None'}">
  <span class="names" class:none={names === ''}>{names || 'None'}</span>
</button>
<dialog popover id="{id}-list" class="picker" aria-labelledby="{id}-title">
  <h4 class="title" id="{id}-title">{label}</h4>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="options" tabindex="0" role="group" aria-labelledby="{id}-title">
    {#each groups as group, at (at)}
      {#if group.label !== null}<p class="group">{group.label}</p>{/if}
      {#each group.options as option (option.id)}
        <label class="option">
          <input type="checkbox" {name} value={option.id} bind:group={picked} disabled={option.disabled && !held.includes(option.id)} />
          <span><bdi>{option.name}</bdi></span>
        </label>
      {/each}
    {/each}
  </div>
  <div class="foot">
    <button type="button" class="button button-secondary button-compact" popovertarget="{id}-list" popovertargetaction="hide">Done</button>
  </div>
</dialog>

<style>
  .opener {
    display: flex;
    align-items: center;
    width: 100%;
    text-align: left;
    cursor: pointer;
  }
  .names {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .none {
    color: var(--muted);
  }
  .opener::after {
    /* Decoration: the button says what it opens. */
    content: "⌄" / "";
    color: var(--muted);
    translate: 0 -0.2em;
  }
  .picker {
    width: min(24rem, 100vw - 2rem);
    max-height: min(32rem, 100dvh - 2rem);
    margin: auto;
    padding: 0;
    border: 1px solid var(--rule);
    border-radius: var(--radius-m);
    background: var(--surface);
    box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.35);
    color: var(--text);
  }
  .picker:popover-open {
    display: flex;
    flex-direction: column;
  }
  .picker::backdrop {
    background: rgb(0 0 0 / 0.5);
  }
  .title {
    padding: 1rem 1rem 0.75rem;
    border-bottom: 1px solid var(--rule);
    color: var(--ink);
    font-size: 0.9375rem;
    font-weight: 600;
    letter-spacing: normal;
    line-height: 1.35;
  }
  .options {
    flex: 1;
    min-height: 0;
    padding: 0.375rem;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .options:focus-visible {
    outline-offset: -2px;
  }
  .group {
    padding: 0.75rem 0.625rem 0.25rem;
    color: var(--muted);
    font-size: 0.8125rem;
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .option {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-height: 2.75rem;
    padding: 0.25rem 0.625rem;
    border-radius: var(--radius-s);
    color: var(--ink);
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .option:hover {
    background: var(--sunken);
  }
  .option:has(:disabled) {
    color: var(--muted);
    cursor: not-allowed;
  }
  .option input {
    flex: none;
    width: 1.125rem;
    height: 1.125rem;
    accent-color: var(--accent);
  }
  .foot {
    display: flex;
    justify-content: flex-end;
    padding: 0.75rem 1rem;
    border-top: 1px solid var(--rule);
  }
</style>
