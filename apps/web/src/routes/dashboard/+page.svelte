<script lang="ts">
import { enhance } from '$app/forms'
import { invalidateAll } from '$app/navigation'
import BotState from '$lib/components/BotState.svelte'
import { pending } from '$lib/pending.svelte'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()

/** How often, and for how long, the list is read again while a bot just added isn't on it yet. */
const POLL_MS = 3000
const WAIT_MS = 60_000

const added = $derived(form !== null && 'added' in form ? form.added : undefined)
const waiting = $derived(added !== undefined && !data.bots.some((bot) => bot.id === added))

// A bot host stores a new bot's token a moment after Discord accepts it; until then it isn't listed.
$effect(() => {
  if (!waiting) return
  const poll = setInterval(() => invalidateAll(), POLL_MS)
  const stop = setTimeout(() => clearInterval(poll), WAIT_MS)
  return () => {
    clearInterval(poll)
    clearTimeout(stop)
  }
})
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
      No bots yet. A bot shows up here once your agent calls Textile with its token, or once you add it below.
    </p>
    <div class="mt-10">
      <a class="button button-primary" href="/docs/connecting/">Connect an agent</a>
    </div>
  {:else}
    <p class="page-lede">
      The bots you manage: those you or your agents brought to Textile, and those whose Discord team you're on.
    </p>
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

  <h2 class="heading" id="add">Add a bot</h2>
  <p class="add-lede">
    Paste a bot's token from the Discord Developer Portal. Textile checks with Discord that it's a bot's, stores it,
    and brings the bot online, as your agent's first call with it would. If you reset a bot's token, paste the new
    one here too.
  </p>
  {#if form !== null && 'refused' in form}
    <p class="notice" data-refused role="alert">{form.refused}</p>
  {:else if form !== null && 'done' in form}
    <!-- A bot already listed can be opened now; a new one lists here in a moment. -->
    <p class="notice" role="status">
      {#if !waiting}
        Discord accepted the token. <a href="/dashboard/{form.added}">Open the bot</a>.
      {:else}
        {form.done}
      {/if}
    </p>
  {/if}
  <form method="POST" action="?/addBot" class="add" use:enhance={changes.submit}>
    <div class="grow">
      <label class="field-label" for="token">Bot token</label>
      <input class="input" id="token" name="token" type="password" required autocomplete="off" spellcheck="false" />
    </div>
    <button class="button button-primary button-compact" disabled={changes.busy}>Add bot</button>
  </form>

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
  .add-lede {
    margin-top: 0.5rem;
    max-width: 40rem;
    color: var(--text);
  }
  .add {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.75rem;
    margin-top: 1.5rem;
  }
  .add .grow {
    flex: 1 1 16rem;
  }
  .add .input {
    width: 100%;
  }
</style>
