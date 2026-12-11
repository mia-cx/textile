<script lang="ts">
import { enhance } from '$app/forms'
import BotState from '$lib/components/BotState.svelte'
import { by, VIEW_ONLY, when } from '$lib/dashboard'
import { pending } from '$lib/pending.svelte'
import type { Change, WorkflowSummary } from '$lib/server/dashboard'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()

const title = $derived(data.bot.name ?? 'Unnamed bot')
const canChange = $derived(data.bot.role === 'manage')

/** What sets a running workflow off: its events, schedules, and route. */
const triggers = ({ enabled }: WorkflowSummary) =>
  enabled === null
    ? []
    : [
        ...enabled.events,
        ...enabled.schedules.map((cron) => `cron ${cron}`),
        ...(enabled.route === null ? [] : ['HTTP route']),
      ]

/** What each change did, after who did it. A subject is a name, never a value. */
const DID: { readonly [action in Change['action']]: (change: Change) => string } = {
  publish: ({ revision, workflowName }) => `published revision ${revision} of ${workflowName}`,
  enable: ({ revision, workflowName }) => `enabled revision ${revision} of ${workflowName}`,
  disable: ({ workflowName }) => `disabled ${workflowName}`,
  delete: ({ workflowName }) => `deleted ${workflowName}`,
  'set-secret': ({ subject }) => `set secret ${subject}`,
  'delete-secret': ({ subject }) => `deleted secret ${subject}`,
  'set-value': ({ subject, workflowName }) => `set value ${subject} in ${workflowName}`,
  'delete-value': ({ subject, workflowName }) => `deleted value ${subject} in ${workflowName}`,
  'cancel-schedule': ({ subject, workflowName }) =>
    `cancelled a scheduled call to ${subject} in ${workflowName}`,
  'write-database': ({ subject }) => `ran ${subject} in the database`,
  'set-token': () => 'set the token',
}

const FROM = { agent: ' through an agent', dashboard: ' from the dashboard' } as const

/** A change in words: "You enabled revision 2 of standup from the dashboard", or a user ID in place of "You". */
const described = (change: Change) => {
  const who = by(change.actorId, data.viewer)
  const from = change.via === null ? '' : FROM[change.via]
  return `${who === 'you' ? 'You' : who} ${DID[change.action](change)}${from}`
}
</script>

{#snippet notice(where: string)}
  {#if form?.where === where && 'refused' in form}
    <p class="notice" data-refused role="alert">{form.refused}</p>
  {:else if form?.where === where && 'done' in form}
    <p class="notice" role="status">{form.done}</p>
  {/if}
{/snippet}

<svelte:head>
  <title>{title} | Textile</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<section class="page dashboard">
  <a class="back-link" href="/dashboard">Your bots</a>
  <div class="bot">
    <img class="avatar" src={data.bot.avatarUrl} alt="" width="64" height="64" />
    <div>
      <h1 class="page-title">{title}</h1>
      <p class="meta"><span class="id">{data.bot.id}</span><BotState running={data.bot.running} refused={data.bot.refused} /></p>
    </div>
  </div>
  {#if !canChange}
    <p class="notice" data-info>{VIEW_ONLY}</p>
  {/if}

  <h2 class="heading">Workflows</h2>
  {#if data.workflows.length === 0}
    <p class="empty">
      No workflows yet. Your agent publishes them with <code class="prose-code">discord_workflow_publish</code>.
    </p>
  {:else}
    <ul class="rows" aria-label="Workflows">
      {#each data.workflows as workflow (workflow.name)}
        {@const fired = triggers(workflow)}
        <li>
          <a class="row" href="/dashboard/{data.bot.id}/{workflow.name}">
            <span class="name">{workflow.name}</span>
            <span class="status">
              {#if workflow.enabled === null}
                Disabled
              {:else}
                Revision {workflow.enabled.revision} running
              {/if}
              {#if workflow.latestRevision !== workflow.enabled?.revision}
                · revision {workflow.latestRevision} not enabled
              {/if}
            </span>
            {#if fired.length > 0}
              <span class="triggers">{fired.join(', ')}</span>
            {/if}
          </a>
        </li>
      {/each}
    </ul>
  {/if}

  <h2 class="heading">Database</h2>
  <ul class="rows">
    <li>
      <a class="row" href="/dashboard/{data.bot.id}/database">
        <span class="name">Tables and queries</span>
        <span class="status">The database its workflows share, to browse and query, with every write previewed first</span>
      </a>
    </li>
  </ul>

  <h2 class="heading" id="secrets">Secrets</h2>
  <p class="lede">
    Credentials the bot's workflows read, such as API keys. A workflow reads only those it declares, and nobody sees a
    value again once it's set, here or anywhere.
  </p>
  {@render notice('secrets')}
  {#if data.secrets.length > 0}
    <ul class="rows" aria-label="Secrets">
      {#each data.secrets as secret (secret.name)}
        <li class="row secret">
          <span class="name">{secret.name}</span>
          <span class="set">Set <time datetime={secret.setAt}>{when(secret.setAt)}</time></span>
          {#if canChange}
            <form method="POST" action="?/deleteSecret" use:enhance={changes.submit}>
              <input type="hidden" name="name" value={secret.name} />
              <button class="button button-danger button-compact" disabled={changes.busy} aria-label="Delete {secret.name}">Delete</button>
            </form>
          {/if}
        </li>
      {/each}
    </ul>
  {:else if !canChange}
    <p class="empty">No secrets set.</p>
  {/if}
  {#if canChange}
    <form method="POST" action="?/setSecret" class="set-secret" use:enhance={changes.submit}>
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
    <p class="hint">Setting a name that exists replaces its value.</p>
  {/if}

  <h2 class="heading" id="changes">Recent changes</h2>
  {#if data.changes.length === 0}
    <p class="empty">No changes yet.</p>
  {:else}
    <ul class="rows" aria-label="Recent changes">
      {#each data.changes as change, at (at)}
        <li class="row change">
          <span>{described(change)}</span>
          <time class="at" datetime={change.at}>{when(change.at)}</time>
        </li>
      {/each}
    </ul>
  {/if}

  {#if canChange}
    <h2 class="heading" id="token">Token</h2>
    <p class="lede">
      After resetting the bot's token in the Discord Developer Portal, paste the new one here. Textile checks with
      Discord that it's this bot's, stores it in place of the old one, and brings the bot back online with it. Anyone
      who only had the old token loses access.
    </p>
    {@render notice('token')}
    <form method="POST" action="?/replaceToken" class="set-secret" use:enhance={changes.submit}>
      <div class="grow">
        <label class="field-label" for="new-token">New token</label>
        <input class="input" id="new-token" name="token" type="password" required autocomplete="off" spellcheck="false" />
      </div>
      <button class="button button-primary button-compact" disabled={changes.busy}>Replace token</button>
    </form>
  {/if}
</section>

<style>
  .bot {
    display: flex;
    align-items: center;
    gap: 1.25rem;
  }
  .avatar {
    flex: none;
    width: clamp(3.5rem, 2.5rem + 3vw, 5rem);
    height: clamp(3.5rem, 2.5rem + 3vw, 5rem);
    border-radius: 50%;
    background: var(--sunken);
  }
  .page-title {
    overflow-wrap: anywhere;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
    margin-top: 0.5rem;
  }
  .id {
    color: var(--muted);
    font-family: var(--font-code);
    font-size: 0.875rem;
  }
  .empty {
    margin-top: 1rem;
  }
  .rows {
    margin-top: 1rem;
  }
  .row {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }
  .name {
    color: var(--ink);
    font-family: var(--font-code);
    font-size: 1rem;
    font-weight: 600;
  }
  .status {
    color: var(--text);
    font-size: 0.9375rem;
  }
  .triggers {
    color: var(--muted);
    font-family: var(--font-code);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }
  .lede {
    margin-top: 0.5rem;
    max-width: 40rem;
    color: var(--text);
  }
  .at {
    color: var(--muted);
    font-size: 0.875rem;
    white-space: nowrap;
  }
  .change {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.25rem 1rem;
  }
  .secret {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 1rem;
  }
  .set {
    flex: 1;
    color: var(--muted);
    font-size: 0.875rem;
  }
  .set-secret {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.75rem;
    margin-top: 1.5rem;
  }
  .set-secret .grow {
    flex: 1 1 12rem;
  }
  .set-secret .input {
    width: 100%;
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
