<script lang="ts">
import type { PageProps } from './$types'

type DashboardBot = PageProps['data']['bots'][number]

let { data }: PageProps = $props()

/** What Textile is doing with each bot. Running says Textile runs its shards, not that Discord shows it connected. */
const STATES = {
  running: 'Running',
  stopped: 'Stopped',
  refused: 'Token refused',
} as const

const stateOf = (bot: DashboardBot): keyof typeof STATES =>
  bot.refused ? 'refused' : bot.running ? 'running' : 'stopped'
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
    <ul class="bots" aria-label="Bots">
      {#each data.bots as bot (bot.id)}
        {@const state = stateOf(bot)}
        <li class="bot">
          <img class="avatar" src={bot.avatarUrl} alt="" width="48" height="48" />
          <div class="who">
            <p class="name">{bot.name ?? 'Unnamed bot'}</p>
            <p class="id">{bot.id}</p>
          </div>
          <p class="state" data-state={state}><span class="dot" aria-hidden="true"></span>{STATES[state]}</p>
        </li>
      {/each}
    </ul>
  {/if}
  <form method="POST" action="/logout" class="mt-16 border-t border-rule pt-4">
    <button class="text-action" type="submit">Sign out</button>
  </form>
</section>

<style>
  .dashboard {
    padding-bottom: clamp(3rem, 8vw, 7rem);
  }
  .bots {
    margin-top: 2.5rem;
    border-top: 1px solid var(--rule);
  }
  .bot {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 1rem;
    padding-block: 1rem;
    border-bottom: 1px solid var(--rule);
  }
  .avatar {
    width: 3rem;
    height: 3rem;
    border-radius: 50%;
    background: var(--sunken);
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
  /* On a narrow phone the state goes under the name, so a long ID never runs into it. */
  @media (max-width: 26.5rem) {
    .bot {
      grid-template-columns: auto minmax(0, 1fr);
      row-gap: 0.25rem;
    }
    .avatar {
      grid-row: span 2;
    }
    .state {
      grid-column: 2;
    }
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
