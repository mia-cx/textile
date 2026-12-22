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

<svelte:head>
  <title>Bots | Textile</title>
</svelte:head>

<main class="console-page" id="content" tabindex="-1">
  <div class="heading">
    <h1 class="console-title">Bots</h1>
    <a class="button button-secondary button-compact" href="/docs/connecting/">Connect an agent</a>
  </div>
  <p class="console-lede">
    The bots you manage: those you or your agents brought to Textile, and those whose Discord team you're on.
  </p>

  <section class="panel" aria-label="Bots">
    {#if data.bots.length === 0}
      <p class="panel-empty">
        No bots yet. A bot shows up here once your agent calls Textile with its token, or once you add it below.
      </p>
    {:else}
      <div class="scroll">
        <table class="facts">
          <thead>
            <tr><th scope="col">Bot</th><th scope="col">Status</th><th scope="col">Your role</th></tr>
          </thead>
          <tbody>
            {#each data.bots as bot (bot.id)}
              <tr>
                <td>
                  <a class="bot row-link" href="/dashboard/{bot.id}">
                    <img class="avatar" src={bot.avatarUrl} alt="" width="32" height="32" />
                    <span class="who">
                      <span class="name">{bot.name ?? 'Unnamed bot'}</span>
                      <span class="mono muted">{bot.id}</span>
                    </span>
                  </a>
                </td>
                <td class="side"><BotState running={bot.running} refused={bot.refused} /></td>
                <td class="muted role">{bot.role === 'manage' ? 'Manage' : 'Read-only'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>

  <section class="panel" aria-labelledby="add" id="add-bot">
    <div class="panel-head"><h2 class="panel-title" id="add">Add a bot</h2></div>
    <div class="panel-body">
      <p class="lede">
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
    </div>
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
  .scroll {
    overflow-x: auto;
  }
  .bot {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    color: inherit;
    text-decoration: none;
  }
  .bot:hover .name {
    text-decoration: underline;
  }
  .avatar {
    flex: none;
    width: 2rem;
    height: 2rem;
    border-radius: 50%;
    background: var(--sunken);
  }
  .who {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .name {
    color: var(--ink);
    font-weight: 550;
    overflow-wrap: anywhere;
  }
  /* On a phone, under the name rather than the avatar. */
  @media (max-width: 40rem) {
    .role {
      padding-left: 2.75rem;
    }
  }
  .lede {
    max-width: 44rem;
    color: var(--text);
  }
  .add {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.75rem;
    margin-top: 1rem;
  }
  .add .grow {
    flex: 1 1 16rem;
  }
  .add .input {
    width: 100%;
  }
</style>
