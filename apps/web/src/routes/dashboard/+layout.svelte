<script lang="ts">
import BotState from '#lib/components/BotState.svelte'
import ConsoleTabs from '#lib/components/ConsoleTabs.svelte'
import { afterNavigate } from '$app/navigation'
import { page } from '$app/state'

let { data, children } = $props()

/** The bot the page is about, which the switcher names; none on the bot list. */
const current = $derived(data.bots.find((bot) => bot.id === page.params.bot))
let switching = $state(false)

/** Where the console starts: a person's bots, and the agents they connected. */
const HOME_TABS = [
  { href: '/dashboard', label: 'Bots' },
  { href: '/dashboard/agents', label: 'Agents' },
]

// The switcher's list closes once it has taken someone to another bot.
afterNavigate(() => {
  switching = false
})
</script>

<!-- Per person, and only where the auth server serves it, so none of the console is one of the site's listed pages. -->
<svelte:head>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="console">
  <header class="bar">
    <nav class="trail" aria-label="Console">
      <a class="home" href="/dashboard"><img src="/icons/light-64.png" alt="" width="20" height="20" />textile</a>
      {#if page.params.bot !== undefined}
        <span class="slash" aria-hidden="true">/</span>
        <details class="switcher" bind:open={switching}>
          <summary>
            {#if current !== undefined}
              <img class="avatar" src={current.avatarUrl} alt="" width="20" height="20" />
            {/if}
            <span class="current">{current?.name ?? page.params.bot}</span>
          </summary>
          <ul class="menu" aria-label="Your bots">
            {#each data.bots as bot (bot.id)}
              <li>
                <a href="/dashboard/{bot.id}" aria-current={bot.id === current?.id ? 'page' : undefined}>
                  <img class="avatar" src={bot.avatarUrl} alt="" width="20" height="20" />
                  <span class="menu-name">{bot.name ?? 'Unnamed bot'}</span>
                  <BotState {bot} />
                </a>
              </li>
            {/each}
            <li class="menu-add"><a href="/dashboard#add-bot">Add a bot</a></li>
            <li><a href="/dashboard/agents">Agents</a></li>
            <!-- On a phone, where the bar has room for the switcher alone. -->
            <li class="menu-account"><a href="/docs/">Docs</a></li>
            <li class="menu-account">
              <form method="POST" action="/logout"><button type="submit">Sign out</button></form>
            </li>
          </ul>
        </details>
      {/if}
    </nav>
    <nav class="account" class:in-menu={page.params.bot !== undefined} aria-label="Account">
      <a href="/docs/">Docs</a>
      <form method="POST" action="/logout">
        <button type="submit">Sign out</button>
      </form>
    </nav>
  </header>
  {#if page.params.bot === undefined}
    <ConsoleTabs label="Bots and agents" tabs={HOME_TABS} here={page.url.pathname.replace(/\/$/, '')} />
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
  .slash {
    color: var(--rule-strong);
    font-size: 1.25rem;
  }
  .switcher {
    position: relative;
    min-width: 0;
  }
  .switcher summary {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.25rem;
    padding: 0 0.625rem;
    border-radius: var(--radius-s);
    color: var(--ink);
    font-weight: 550;
    list-style: none;
    cursor: pointer;
  }
  .switcher summary::-webkit-details-marker {
    display: none;
  }
  .switcher summary::after {
    /* Decoration: the disclosure announces its own state. */
    content: "⌄" / "";
    color: var(--muted);
    translate: 0 -0.2em;
  }
  .switcher summary:hover,
  .switcher[open] summary {
    background: var(--sunken);
  }
  .current {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .avatar {
    flex: none;
    width: 1.25rem;
    height: 1.25rem;
    border-radius: 50%;
    background: var(--sunken);
  }
  /* Over the page, not in its flow, so opening it moves nothing. */
  .menu {
    position: absolute;
    top: calc(100% + 0.375rem);
    left: 0;
    z-index: 20;
    width: max-content;
    min-width: 16rem;
    max-width: calc(100vw - 2 * var(--console-gutter));
    padding: 0.375rem;
    border: 1px solid var(--rule);
    border-radius: var(--radius-m);
    background: var(--surface);
    box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.35);
  }
  .menu a,
  .menu button {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.625rem;
    min-height: 2.5rem;
    padding: 0 0.625rem;
    border-radius: var(--radius-s);
    color: var(--ink);
    text-decoration: none;
  }
  .menu a:hover,
  .menu button:hover,
  .menu a[aria-current="page"] {
    background: var(--sunken);
  }
  .menu-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .menu :global(.state) {
    font-size: 0.8125rem;
  }
  .menu-add {
    margin-top: 0.375rem;
    padding-top: 0.375rem;
    border-top: 1px solid var(--rule);
  }
  .menu-add a {
    display: flex;
    color: var(--accent-text);
  }
  .menu-account {
    display: none;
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
  /* On a phone the menu spans the bar and takes the account links, and everything in both is a finger tall. */
  @media (max-width: 40rem) {
    .bar {
      position: relative;
      gap: 0.5rem;
    }
    .trail {
      gap: 0;
    }
    .switcher {
      position: static;
    }
    .switcher summary,
    .menu a,
    .menu button,
    .account a,
    .account button {
      min-height: 2.75rem;
    }
    .menu {
      top: calc(100% - 0.25rem);
      right: var(--console-gutter);
      left: var(--console-gutter);
      width: auto;
      max-width: none;
    }
    .menu button {
      width: 100%;
      text-align: left;
      cursor: pointer;
    }
    .menu-account {
      display: block;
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
