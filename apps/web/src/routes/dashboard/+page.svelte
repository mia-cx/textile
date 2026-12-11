<script lang="ts">
import BotState from '$lib/components/BotState.svelte'
import type { PageProps } from './$types'

let { data }: PageProps = $props()
</script>

<!-- Per person, and only where the auth server serves it, so it isn't one of the site's listed pages. -->
<svelte:head>
  <title>Your bots | Textile</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<section class="page dashboard">
  <h1 class="page-title">Your bots</h1>
  {#if data.bots.length === 0}
    <p class="page-lede">
      No bots yet. A bot shows up here once your agent calls Textile with its token.
    </p>
    <div class="mt-10">
      <a class="button button-primary" href="/docs/connecting/">Connect an agent</a>
    </div>
  {:else}
    <p class="page-lede">The bots your agents brought to Textile.</p>
    <ul class="rows" aria-label="Bots">
      {#each data.bots as bot (bot.id)}
        <li>
          <a class="row bot" href="/dashboard/{bot.id}">
            <img class="avatar" src={bot.avatarUrl} alt="" width="48" height="48" />
            <span class="who">
              <span class="name">{bot.name ?? 'Unnamed bot'}</span>
              <span class="id">{bot.id}</span>
            </span>
            <BotState running={bot.running} refused={bot.refused} />
          </a>
        </li>
      {/each}
    </ul>
  {/if}
  <form method="POST" action="/logout" class="mt-16 border-t border-rule pt-4">
    <button class="text-action" type="submit">Sign out</button>
  </form>
</section>

<style>
  .bot {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 1rem;
  }
  .avatar {
    width: 3rem;
    height: 3rem;
    border-radius: 50%;
    background: var(--sunken);
  }
  .who {
    display: flex;
    flex-direction: column;
  }
  .name {
    color: var(--ink);
    font-size: 1.125rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .id {
    color: var(--muted);
    font-family: var(--font-code);
    font-size: 0.875rem;
  }
  /* On a narrow phone the state goes under the name, so a long ID never runs into it. */
  @media (max-width: 26.5rem) {
    .bot {
      grid-template-columns: auto minmax(0, 1fr);
      row-gap: 0.25rem;
    }
    .avatar {
      grid-row: span 2;
    }
    .bot > :global(.state) {
      grid-column: 2;
    }
  }
</style>
