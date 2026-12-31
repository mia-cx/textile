<script lang="ts">
import { when } from '#lib/dashboard.ts'
import { pending } from '#lib/pending.svelte.ts'
import { enhance } from '$app/forms'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()
const canChange = $derived(data.bot.role === 'manage')
</script>

<svelte:head>
  <title>Secrets | {data.bot.name ?? 'Unnamed bot'} | Textile</title>
</svelte:head>

<h1 class="console-title">Secrets</h1>
<p class="console-lede">
  Credentials the bot's workflows read, such as API keys. A workflow reads only those it declares, and nobody sees a
  value again once it's set, here or anywhere.
</p>

{#if form !== null && 'refused' in form}
  <p class="notice" data-refused role="alert">{form.refused}</p>
{:else if form !== null && 'done' in form}
  <p class="notice" role="status">{form.done}</p>
{/if}

<section class="panel" aria-label="Secrets">
  {#if data.secrets.length === 0}
    <p class="panel-empty">No secrets set.</p>
  {:else}
    <table class="facts">
      <thead>
        <tr><th scope="col">Name</th><th scope="col">Set</th>{#if canChange}<th scope="col"><span class="sr-only">Actions</span></th>{/if}</tr>
      </thead>
      <tbody>
        {#each data.secrets as secret (secret.name)}
          <tr>
            <td class="mono name">{secret.name}</td>
            <td class="muted"><time datetime={secret.setAt}>{when(secret.setAt)}</time></td>
            {#if canChange}
              <td class="end side">
                <form method="POST" action="?/deleteSecret" use:enhance={changes.submit}>
                  <input type="hidden" name="name" value={secret.name} />
                  <button class="button button-danger button-compact" disabled={changes.busy} aria-label="Delete {secret.name}">Delete</button>
                </form>
              </td>
            {/if}
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
  {#if canChange}
    <form method="POST" action="?/setSecret" class="set" use:enhance={changes.submit}>
      <div>
        <label class="field-label" for="secret-name">Name</label>
        <input class="input name-input" id="secret-name" name="name" required pattern="[A-Z_][A-Z0-9_]*" maxlength="64" autocomplete="off" spellcheck="false" placeholder="WEBHOOK_SECRET" value={form !== null && 'name' in form ? form.name : ''} />
      </div>
      <div class="grow">
        <label class="field-label" for="secret-value">Value</label>
        <input class="input" id="secret-value" name="value" type="password" required autocomplete="off" />
      </div>
      <button class="button button-primary button-compact" disabled={changes.busy}>Set secret</button>
    </form>
  {/if}
</section>
{#if canChange}
  <p class="hint">Setting a name that exists replaces its value.</p>
{/if}

<style>
  .panel {
    margin-top: 1.5rem;
  }
  .set {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.75rem;
    padding: 1rem;
    border-top: 1px solid var(--rule);
    background: var(--sunken);
  }
  .set .grow {
    flex: 1 1 12rem;
  }
  .set .input {
    width: 100%;
  }
  .name {
    overflow-wrap: anywhere;
  }
  .name-input {
    font-family: var(--font-code);
  }
  .hint {
    margin-top: 0.5rem;
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
