<script lang="ts">
import SettingField from '#lib/components/SettingField.svelte'
import type { Feature } from '#lib/server/servers.ts'
import { heldBy, kindOf, type OptionGroup, type Shown, titled } from '#lib/settings.ts'
import type { SubmitFunction } from '$app/forms'
import { enhance } from '$app/forms'

/**
 * One feature of a bot in a server, as a form over all its settings. It is off until someone saves it, as with its
 * slash command, and turning it off forgets its settings.
 */
let {
  id,
  feature,
  server,
  roles,
  channels,
  result,
}: {
  /** `<bot>/<workflow>/<feature>`, which its form sends. */
  id: string
  feature: Feature
  /** The server's name. */
  server: string
  roles: ReadonlyArray<OptionGroup>
  channels: ReadonlyArray<OptionGroup>
  /** What the last change to this feature did, or why it was refused, with the form as it was filled in. */
  result:
    | { readonly done: string }
    | {
        readonly refused: string
        readonly filled:
          | { readonly shown: ReadonlyArray<Shown>; readonly now: ReadonlyArray<Shown> }
          | undefined
      }
    | undefined
} = $props()

const isOn = $derived(feature.values !== null)
/** Each control as it is saved. */
const saved = () =>
  feature.settings.map(
    (setting): Shown => ({
      name: setting.name,
      kind: kindOf(setting),
      held: heldBy(setting, feature.values?.[setting.name]),
    }),
  )
/**
 * Each control as this panel showed it, which the form carries so that only what the person changed is asked for. Only a
 * change to this feature starts it over: saving another reloads the page's data, which may bring what someone else set
 * here, while these controls still hold what they did. A form refused without JavaScript comes back as it was filled in,
 * and as it was first shown.
 */
// svelte-ignore state_referenced_locally
const filled = result !== undefined && 'refused' in result ? result.filled : undefined
let shown = $state.raw(filled?.shown ?? saved())
/** What the controls start with. */
// svelte-ignore state_referenced_locally
let start = $state.raw(filled?.now ?? shown)

let busy = $state(false)
const submit: SubmitFunction = () => {
  busy = true
  return async ({ result, update }) => {
    await update({ navigate: false, reset: false })
    if (result.type === 'success') {
      shown = saved()
      start = shown
    }
    busy = false
  }
}
</script>

<section class="panel" {id} aria-labelledby="{id}-title">
  <div class="panel-head">
    <div class="about">
      <h3 class="panel-title" id="{id}-title">{titled(feature.name)}</h3>
      <p class="description">{feature.description}</p>
    </div>
    <span class="state">{isOn ? 'On' : 'Off'}</span>
  </div>
  <form method="POST" action="?/set#{id}" id="{id}-form" use:enhance={submit}>
    <input type="hidden" name="feature" value={id} />
    <input type="hidden" name="shown" value={JSON.stringify(shown)} />
    {#key start}
      {#each feature.settings as setting (setting.name)}
        <SettingField
          id="{id}/{setting.name}"
          {setting}
          held={start.find(({ name }) => name === setting.name)?.held ?? []}
          {roles}
          {channels}
        />
      {/each}
    {/key}
  </form>
  <!-- The result has room of its own, and each button its own place, so neither moves anything as it comes and goes. -->
  <div class="foot">
    <button class="button button-primary button-compact save" form="{id}-form" disabled={busy}>{isOn ? 'Save' : 'Turn on'}</button>
    <p class="result" role="status" data-refused={result !== undefined && 'refused' in result ? '' : undefined}>
      {#if result !== undefined}{'refused' in result ? result.refused : result.done}{/if}
    </p>
    {#if isOn}
      <button type="button" class="button button-danger button-compact off" popovertarget="{id}-off">Turn off</button>
      <!-- A popover, so it opens, closes on Escape, and returns focus without JavaScript. -->
      <dialog popover id="{id}-off" class="confirm" aria-labelledby="{id}-off-title">
        <h4 class="question" id="{id}-off-title">Turn off {titled(feature.name)} in <bdi>{server}</bdi> and delete its settings?</h4>
        <form method="POST" action="?/reset#{id}" use:enhance={submit}>
          <input type="hidden" name="feature" value={id} />
          <!-- First, so it takes focus as the dialog opens. -->
          <button type="button" class="button button-secondary button-compact" popovertarget="{id}-off" popovertargetaction="hide">Cancel</button>
          <button class="button button-danger button-compact" disabled={busy}>Turn off</button>
        </form>
      </dialog>
    {/if}
  </div>
</section>

<style>
  .panel {
    margin-top: 1rem;
    scroll-margin-top: 1rem;
  }
  .about {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0 0.75rem;
    min-width: 0;
    padding-block: 0.625rem;
  }
  .description {
    color: var(--muted);
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }
  .state {
    flex: none;
    color: var(--muted);
    font-size: 0.875rem;
  }
  .foot {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 1rem;
    min-height: 4.25rem;
    padding: 0.75rem 1rem;
    background: var(--sunken);
  }
  /* As wide as its longer label. */
  .save {
    min-width: 6.5rem;
  }
  .result {
    max-height: 2.75rem;
    color: var(--running);
    font-size: 0.875rem;
    line-height: 1.35;
    overflow-wrap: anywhere;
    overflow-y: auto;
  }
  .result[data-refused] {
    color: var(--refused);
  }
  /* The result's room is two lines under the buttons; a longer one scrolls. */
  @media (max-width: 40rem) {
    .foot {
      grid-template-columns: auto 1fr;
      grid-template-rows: auto 2.25rem;
      gap: 0.5rem 1rem;
      padding-bottom: 0.5rem;
    }
    .off {
      grid-area: 1 / 2;
      justify-self: end;
    }
    .result {
      grid-area: 2 / 1 / auto / -1;
      align-self: start;
      max-height: 2.25rem;
      font-size: 0.8125rem;
    }
  }
  .confirm {
    width: min(26rem, 100vw - 2rem);
    margin: auto;
    padding: 1.25rem;
    border: 1px solid var(--rule);
    border-radius: var(--radius-m);
    background: var(--surface);
    box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.35);
  }
  .confirm::backdrop {
    background: rgb(0 0 0 / 0.5);
  }
  .question {
    color: var(--ink);
    font-size: 1.125rem;
    font-weight: 600;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .confirm form {
    display: flex;
    justify-content: flex-end;
    gap: 0.75rem;
    margin-top: 1.25rem;
  }
</style>
