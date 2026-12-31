<script lang="ts">
import Picker from '#lib/components/Picker.svelte'
import {
  asText,
  fieldName,
  kindOf,
  type OptionGroup,
  type Setting,
  titled,
  withHeld,
} from '#lib/settings.ts'

/** One of a feature's settings: what it is called and is for, beside the control its type takes. */
let {
  id,
  setting,
  held,
  roles,
  channels,
}: {
  id: string
  setting: Setting
  /** What the control holds, as `heldBy` says. */
  held: ReadonlyArray<string>
  roles: ReadonlyArray<OptionGroup>
  channels: ReadonlyArray<OptionGroup>
} = $props()

/** A setting typed at more than this many characters gets a text area. */
const ONE_LINE = 100

const kind = $derived(kindOf(setting))
const name = $derived(fieldName(setting.name))
const label = $derived(titled(setting.name))
const text = $derived(held[0] ?? '')
const type = $derived(setting.type === 'role' ? 'role' : 'channel')
const groups = $derived(withHeld(type === 'role' ? roles : channels, held, type))
const limit = $derived(setting.maxLength ?? (setting.list ? 1000 : ONE_LINE))
const fallback = $derived(setting.default === undefined ? '' : asText(setting.default))
const isLong = $derived(
  setting.type === 'string' && (limit > ONE_LINE || /\n/.test(`${text}${fallback}`)),
)
/** What an empty field shows: the default, or else how to write what it takes. */
const placeholder = $derived.by(() => {
  if (fallback !== '') return fallback
  if (setting.type === 'user') return setting.list ? 'User IDs, separated by commas' : 'User ID'
  return setting.list ? 'Separated by commas' : undefined
})
const none = $derived(
  groups.flatMap(({ options }) => options).find((option) => option.id === fallback)?.name,
)
</script>

<div class="field">
  <div class="about">
    <label class="label" for={id}>{label}</label>
    <p class="description" id="{id}-about">{setting.description}</p>
  </div>
  <div class="control" class:select={kind === 'one'}>
    {#if kind === 'check'}
      <input type="checkbox" class="check" {id} {name} value="on" checked={held.length > 0} aria-describedby="{id}-about" />
    {:else if kind === 'many'}
      <Picker {id} {name} {label} describedby="{id}-about" {held} {groups} />
    {:else if kind === 'one'}
      <select class="input" {id} {name} aria-describedby="{id}-about">
        <option value="" selected={text === ''}>{none === undefined ? 'None' : `Default: ${none}`}</option>
        {#each groups as group, at (at)}
          {#snippet options()}
            {#each group.options as option (option.id)}
              <option value={option.id} selected={option.id === text} disabled={option.disabled && option.id !== text}>{option.name}</option>
            {/each}
          {/snippet}
          {#if group.label === null}{@render options()}{:else}<optgroup label={group.label}>{@render options()}</optgroup>{/if}
        {/each}
      </select>
    {:else if setting.type === 'integer' && !setting.list}
      <input class="input" type="number" step="1" {id} {name} value={text} {placeholder} aria-describedby="{id}-about" />
    {:else if isLong}
      <textarea class="input" rows="3" {id} {name} value={text} {placeholder} maxlength={limit} aria-describedby="{id}-about"></textarea>
    {:else}
      <input class="input" type="text" {id} {name} value={text} {placeholder} maxlength={limit} autocomplete="off" aria-describedby="{id}-about" />
    {/if}
  </div>
</div>

<style>
  /* What it is on the left, its control on the right; on a phone, one above the other. */
  .field {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr);
    gap: 0.5rem 2rem;
    align-items: center;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid var(--rule);
  }
  .label {
    color: var(--ink);
    font-weight: 550;
    overflow-wrap: anywhere;
  }
  .description {
    color: var(--muted);
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }
  .control {
    display: flex;
    min-width: 0;
    min-height: 2.75rem;
    align-items: center;
  }
  .control :global(.input) {
    width: 100%;
    min-width: 0;
  }
  /* A select looks as the picker's button does. */
  .select {
    position: relative;
  }
  .select select {
    appearance: none;
    padding-right: 2rem;
    text-overflow: ellipsis;
    cursor: pointer;
  }
  .select::after {
    content: "⌄" / "";
    position: absolute;
    right: 0.8125rem;
    color: var(--muted);
    pointer-events: none;
    translate: 0 -0.2em;
  }
  .control textarea {
    font-family: inherit;
    font-size: inherit;
  }
  .check {
    width: 1.25rem;
    height: 1.25rem;
    accent-color: var(--accent);
    cursor: pointer;
  }
  ::placeholder {
    color: var(--muted);
    opacity: 1;
  }
  /* A checkbox stays beside what it is for. */
  @media (max-width: 40rem) {
    .field {
      grid-template-columns: minmax(0, 1fr);
    }
    .field:has(.check) {
      grid-template-columns: minmax(0, 1fr) auto;
    }
  }
</style>
