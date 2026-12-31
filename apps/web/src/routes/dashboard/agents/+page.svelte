<script lang="ts">
import { when } from '#lib/dashboard.ts'
import { pending } from '#lib/pending.svelte.ts'
import { enhance } from '$app/forms'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()

/** What the bots an agent may act as, or has used, are called; one the person doesn't manage now, or that Discord can't name, by its ID. */
const named = (ids: ReadonlyArray<string>) =>
  ids.map((id) => data.bots.find((bot) => bot.id === id)?.name ?? id).join(', ')
</script>

<svelte:head>
  <title>Agents | Textile</title>
</svelte:head>

<main class="console-page" id="content" tabindex="-1">
  <div class="heading">
    <h1 class="console-title">Agents</h1>
    {#if data.agents.length > 0}
      <a class="button button-secondary button-compact" href="/docs/connecting/">Connect an agent</a>
    {/if}
  </div>

  {#if form !== null}
    <p class="notice" role="status">{form.done}</p>
  {/if}

  <section class="panel" aria-label="Agents">
    {#if data.agents.length === 0}
      <p class="panel-empty">
        No agents yet. Add Textile to your agent and sign in, and it shows up here.
        <a href="/docs/connecting/">Connect an agent</a>
      </p>
    {:else}
      <table class="facts">
        <thead>
          <tr>
            <th scope="col">Agent</th>
            <th scope="col">Bots</th>
            <th scope="col">Connected</th>
            <th scope="col">Last used</th>
            <th scope="col"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each data.agents as agent (agent.id)}
            <tr>
              <!-- The client picked its own name, so its direction stays its own too. -->
              <td class="name"><bdi>{agent.name}</bdi></td>
              <td class="muted bots" data-label={agent.bots.length === 0 ? undefined : 'Bots'}>{agent.bots.length === 0 ? 'No bots' : named(agent.bots)}</td>
              <td class="muted when" data-label="Connected"><time datetime={agent.connectedAt}>{when(agent.connectedAt)}</time></td>
              <td class="muted when" data-label={agent.lastUsedAt === null ? undefined : 'Last used'}>
                {#if agent.lastUsedAt === null}Never used{:else}<time datetime={agent.lastUsedAt}>{when(agent.lastUsedAt)}</time>{/if}
              </td>
              <td class="end side">
                <button type="button" class="button button-danger button-compact" popovertarget="revoke-{agent.id}" aria-label="Revoke {agent.name}">Revoke</button>
                <!-- A popover, so it opens, closes on Escape, and returns focus without JavaScript. -->
                <dialog popover id="revoke-{agent.id}" class="confirm" aria-labelledby="revoke-{agent.id}-title">
                  <h2 class="question" id="revoke-{agent.id}-title">Revoke <bdi>{agent.name}</bdi>?</h2>
                  <form method="POST" action="?/revoke" use:enhance={changes.submit}>
                    <input type="hidden" name="id" value={agent.id} />
                    <input type="hidden" name="name" value={agent.name} />
                    <!-- First, so it takes focus as the dialog opens. -->
                    <button type="button" class="button button-secondary button-compact" popovertarget="revoke-{agent.id}" popovertargetaction="hide">Cancel</button>
                    <button class="button button-danger button-compact" disabled={changes.busy}>Revoke agent</button>
                  </form>
                </dialog>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>
</main>

<style>
  .heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }
  .panel {
    margin-top: 1.5rem;
  }
  .name {
    color: var(--ink);
    font-weight: 550;
    overflow-wrap: anywhere;
  }
  .bots {
    overflow-wrap: anywhere;
  }
  .when {
    white-space: nowrap;
  }
  .confirm {
    width: min(26rem, 100vw - 2rem);
    margin: auto;
    padding: 1.25rem;
    border: 1px solid var(--rule);
    border-radius: var(--radius-m);
    background: var(--surface);
    box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.35);
    text-align: left;
    white-space: normal;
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
  /* On a phone the name sits level with its button, and each fact takes a line of its own. */
  @media (max-width: 40rem) {
    .name {
      align-self: center;
    }
    .bots,
    .when {
      flex-basis: 100%;
    }
  }
</style>
