<script lang="ts">
import { pending } from '#lib/pending.svelte.ts'
import { enhance } from '$app/forms'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()

let confirm = $state<HTMLDialogElement>()
let copy = $state<'ready' | 'copied' | 'failed'>('ready')

async function copyLink() {
  try {
    await navigator.clipboard.writeText(data.link)
    copy = 'copied'
  } catch {
    copy = 'failed'
  }
  setTimeout(() => (copy = 'ready'), 2000)
}
</script>

<svelte:head>
  <title>Invites | Textile</title>
</svelte:head>

<main class="console-page" id="content" tabindex="-1">
  <h1 class="console-title">Invites</h1>

  {#if form !== null}
    <p class="notice" role="status">{form.done}</p>
  {/if}

  <section class="panel" aria-labelledby="link-title">
    <div class="panel-head">
      <h2 class="panel-title" id="link-title">Your invite link</h2>
      <span class="left">{data.left} of {data.limit} left</span>
    </div>
    <div class="panel-body">
      {#if data.left === 0}
        <p>You've used all your invites.</p>
      {:else}
        <p>Anyone who signs in through this link gets access to Textile.</p>
        <div class="link">
          <input class="input" readonly value={data.link} aria-labelledby="link-title" onfocus={(event) => event.currentTarget.select()} />
          <button type="button" class="button button-primary button-compact" onclick={copyLink} aria-live="polite">
            <!-- The labels share one cell, so the button keeps its width as they change. -->
            <span class="labels">
              <span class:shown={copy === 'ready'}>Copy link</span>
              <span class:shown={copy === 'copied'}>Copied</span>
              <span class:shown={copy === 'failed'}>Copy failed</span>
            </span>
          </button>
          <button type="button" class="button button-secondary button-compact" popovertarget="replace">Replace link</button>
        </div>
        <!-- A popover, so it opens, closes on Escape, and returns focus without JavaScript. -->
        <dialog popover id="replace" class="confirm" aria-labelledby="replace-title" bind:this={confirm}>
          <h2 class="question" id="replace-title">Replace your invite link?</h2>
          <p>This link stops working, wherever you shared it. The new one has the invites you have left.</p>
          <form
            method="POST"
            action="?/replace"
            use:enhance={(submitted) => {
              confirm?.hidePopover()
              return changes.submit(submitted)
            }}
          >
            <!-- First, so it takes focus as the dialog opens. -->
            <button type="button" class="button button-secondary button-compact" popovertarget="replace" popovertargetaction="hide">Cancel</button>
            <button class="button button-danger button-compact" disabled={changes.busy}>Replace link</button>
          </form>
        </dialog>
      {/if}
    </div>
  </section>
</main>

<style>
  .panel {
    margin-top: 1.5rem;
  }
  .left {
    color: var(--muted);
    font-size: 0.875rem;
    font-variant-numeric: tabular-nums;
  }
  .link {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin-top: 1rem;
  }
  .link .input {
    flex: 1 1 24rem;
    min-width: 0;
    font-family: var(--font-code);
    font-size: 0.875rem;
    text-overflow: ellipsis;
  }
  .labels {
    display: grid;
    justify-items: center;
  }
  .labels span {
    grid-area: 1 / 1;
    visibility: hidden;
  }
  .labels .shown {
    visibility: visible;
  }
  .confirm {
    width: min(26rem, 100vw - 2rem);
    margin: auto;
    padding: 1.25rem;
    border: 1px solid var(--rule);
    border-radius: var(--radius-m);
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.35);
  }
  .confirm::backdrop {
    background: rgb(0 0 0 / 0.5);
  }
  .question {
    margin-bottom: 0.5rem;
    color: var(--ink);
    font-size: 1.125rem;
    font-weight: 600;
    line-height: 1.35;
  }
  .confirm form {
    display: flex;
    justify-content: flex-end;
    gap: 0.75rem;
    margin-top: 1.25rem;
  }
  /* On a phone the link takes a line, and its buttons share the next. */
  @media (max-width: 40rem) {
    .link .input {
      flex-basis: 100%;
    }
    .link .button {
      flex: 1;
    }
  }
</style>
