<script lang="ts">
import type { Snippet } from 'svelte'
import ConsoleTabs from '#lib/components/ConsoleTabs.svelte'

/**
 * The console's shell, for the people who run bots and those who run servers alike: its bar, and either its top tabs,
 * with `here` the `href` of the one showing, or `switcher`, which names what the page is about and holds the account
 * links on a phone.
 */
let { here, switcher, children }: { here: string; switcher?: Snippet; children: Snippet } = $props()

/** Where the console starts: a person's bots, the servers they configure, the agents they connected, and their invites. */
const TABS = [
  { href: '/dashboard', label: 'Bots' },
  { href: '/servers', label: 'Servers' },
  { href: '/dashboard/agents', label: 'Agents' },
  { href: '/dashboard/invites', label: 'Invites' },
]
</script>

<!-- Per person, and only where the auth server serves it, so none of the console is one of the site's listed pages. -->
<svelte:head>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="console">
  <header class="bar">
    <nav class="trail" aria-label="Console">
      <a class="home" href="/dashboard"><img src="/icons/light-64.png" alt="" width="20" height="20" />textile</a>
      {@render switcher?.()}
    </nav>
    <nav class="account" class:in-menu={switcher !== undefined} aria-label="Account">
      <a href="/docs/">Docs</a>
      <form method="POST" action="/logout">
        <button type="submit">Sign out</button>
      </form>
    </nav>
  </header>
  {#if switcher === undefined}
    <ConsoleTabs label="Bots, servers, agents, and invites" tabs={TABS} {here} />
  {/if}
  {@render children()}
</div>

<style>
  /* A page that grows past the window as its data changes moves nothing sideways. */
  :global(html:has(.console)) {
    scrollbar-gutter: stable;
  }
  /* A console, denser than the site's reading pages: 15px text, rows of facts, controls where their subject is. */
  .console {
    min-height: 100dvh;
    font-size: 0.9375rem;
    line-height: 1.5;
  }
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    height: 3.5rem;
    padding-inline: calc(var(--console-inset) - 0.625rem);
  }
  .trail,
  .account {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }
  .home {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.75rem;
    padding-inline: 0.625rem;
    color: var(--ink);
    font-size: 1.125rem;
    font-weight: 600;
    letter-spacing: -0.04em;
    text-decoration: none;
  }
  /* The mark is light; on paper it would wash out, so light mode shows the name alone. */
  .home img {
    display: none;
  }
  @media (prefers-color-scheme: dark) {
    .home img {
      display: block;
    }
  }
  .account a,
  .account button {
    display: inline-flex;
    align-items: center;
    min-height: 2.25rem;
    padding: 0 0.625rem;
    border-radius: var(--radius-s);
    color: var(--muted);
    text-decoration: none;
    cursor: pointer;
  }
  .account a:hover,
  .account button:hover {
    background: var(--sunken);
    color: var(--ink);
  }
  /* On a phone the switcher's menu takes the account links, and everything here is a finger tall. */
  @media (max-width: 40rem) {
    .bar {
      position: relative;
      gap: 0.5rem;
    }
    .trail {
      gap: 0;
    }
    .account a,
    .account button {
      min-height: 2.75rem;
    }
    .account.in-menu {
      display: none;
    }
  }
  /* The bar, the tabs, and every page line up on one column, 78rem at most, centred on a wide screen. Its percentage
     resolves against the full-width block it pads. */
  :global(:root) {
    --console-gutter: clamp(1rem, 3vw, 2rem);
    --console-inset: max(var(--console-gutter), (100% - 78rem) / 2);
  }
</style>
