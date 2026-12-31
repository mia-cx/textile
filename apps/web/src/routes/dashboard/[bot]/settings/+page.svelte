<script lang="ts">
import { pending } from '#lib/pending.svelte.ts'
import { enhance } from '$app/forms'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()
</script>

<svelte:head>
  <title>Settings | {data.bot.name ?? 'Unnamed bot'} | Textile</title>
</svelte:head>

<h1 class="console-title">Settings</h1>

<section class="panel" aria-labelledby="general">
  <div class="panel-head"><h2 class="panel-title" id="general">General</h2></div>
  <dl class="facts-list">
    <div><dt>Name</dt><dd>{data.bot.name ?? 'Unnamed bot'}</dd></div>
    <div><dt>Application ID</dt><dd class="mono">{data.bot.id}</dd></div>
    <div><dt>Your role</dt><dd>{data.bot.role === 'manage' ? 'Manage' : 'Read-only'}</dd></div>
  </dl>
</section>

{#if data.bot.role === 'manage'}
  <section class="panel" aria-labelledby="token">
    <div class="panel-head"><h2 class="panel-title" id="token">Token</h2></div>
    <div class="panel-body">
      <p class="lede">
        After resetting the bot's token in the Discord Developer Portal, paste the new one here. Textile checks with
        Discord that it's this bot's, stores it in place of the old one, and brings the bot back online with it. Anyone
        who only had the old token loses access.
      </p>
      {#if form !== null && 'refused' in form}
        <p class="notice" data-refused role="alert">{form.refused}</p>
      {:else if form !== null && 'done' in form}
        <p class="notice" role="status">{form.done}</p>
      {/if}
      <form method="POST" action="?/replaceToken" class="set" use:enhance={changes.submit}>
        <div class="grow">
          <label class="field-label" for="new-token">New token</label>
          <input class="input" id="new-token" name="token" type="password" required autocomplete="off" spellcheck="false" />
        </div>
        <button class="button button-primary button-compact" disabled={changes.busy}>Replace token</button>
      </form>
    </div>
  </section>
{/if}

<style>
  .panel {
    margin-top: 1.5rem;
  }
  .facts-list > div {
    display: grid;
    grid-template-columns: minmax(6.5rem, 14rem) minmax(0, 1fr);
    gap: 1rem;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid var(--rule);
  }
  @media (max-width: 40rem) {
    .facts-list > div {
      grid-template-columns: 6.5rem minmax(0, 1fr);
    }
  }
  .facts-list > div:last-child {
    border-bottom: none;
  }
  .facts-list dt {
    color: var(--muted);
  }
  .facts-list dd {
    color: var(--ink);
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-code);
    font-size: 0.875rem;
  }
  .lede {
    max-width: 44rem;
    color: var(--text);
  }
  .set {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.75rem;
    margin-top: 1rem;
  }
  .set .grow {
    flex: 1 1 16rem;
  }
  .set .input {
    width: 100%;
  }
</style>
