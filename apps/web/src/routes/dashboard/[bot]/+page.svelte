<script lang="ts">
import BotState from '$lib/components/BotState.svelte'
import type { WorkflowSummary } from '$lib/server/dashboard'
import type { PageProps } from './$types'

let { data }: PageProps = $props()

const title = $derived(data.bot.name ?? 'Unnamed bot')

/** What sets a running workflow off: its events, schedules, and route. */
const triggers = ({ enabled }: WorkflowSummary) =>
  enabled === null
    ? []
    : [
        ...enabled.events,
        ...enabled.schedules.map((cron) => `cron ${cron}`),
        ...(enabled.route === null ? [] : ['HTTP route']),
      ]
</script>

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
  .heading {
    margin-top: 3.5rem;
    color: var(--ink);
    font-size: 1.5rem;
    font-weight: 600;
    letter-spacing: -0.02em;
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
</style>
