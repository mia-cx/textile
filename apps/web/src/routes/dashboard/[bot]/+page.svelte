<script lang="ts">
import BotState from '#lib/components/BotState.svelte'
import {
  COMMANDS_LEFT,
  described,
  OUTCOMES,
  shardState,
  stateOf,
  took,
  triggers,
  when,
} from '#lib/dashboard.ts'
import { pending } from '#lib/pending.svelte.ts'
import { pollWhile } from '#lib/poll.svelte.ts'
import { enhance } from '$app/forms'
import { page } from '$app/state'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()

/** How many of the newest runs and changes the overview shows; their tabs show the rest. */
const RUNS_SHOWN = 8
const CHANGES_SHOWN = 6

const title = $derived(data.bot.name ?? 'Unnamed bot')
const base = $derived(`/dashboard/${data.bot.id}`)
const running = $derived(data.workflows.filter((workflow) => workflow.enabled !== null).length)
const failed = $derived(data.runs.filter((run) => run.outcome !== 'completed').length)
const lastRun = $derived(data.runs[0])
const shards = $derived(data.bot.shards ?? [])

// A bot coming online, or back, gets there a few seconds after the page is read.
pollWhile(() => {
  const state = stateOf(data.bot)
  return state === 'running' || (state === 'stopped' && (data.bot.kept === true || running > 0))
})
</script>

<svelte:head>
  <title>{title} | Textile</title>
</svelte:head>

<header class="identity">
  <img class="avatar" src={data.bot.avatarUrl} alt="" width="48" height="48" />
  <div>
    <h1 class="console-title">{title}</h1>
    <p class="meta"><span class="id">{data.bot.id}</span><BotState bot={data.bot} /></p>
  </div>
  {#if !data.bot.refused}
    <div class="presence">
      {#if form?.refused !== undefined}
        <p role="alert">{form.refused}</p>
      {:else if running > 0}
        <p>Enabled workflows keep it online.</p>
      {:else if data.bot.role === 'manage'}
        <form method="POST" use:enhance={changes.submit}>
          {#if !data.bot.kept}
            <button class="button button-secondary button-compact" formaction="?/keepOnline" disabled={changes.busy}>
              Keep online
            </button>
          {/if}
          {#if data.bot.kept || data.bot.running}
            <button class="button button-secondary button-compact" formaction="?/goOffline" disabled={changes.busy}>
              Let go offline
            </button>
          {/if}
        </form>
      {/if}
    </div>
  {/if}
</header>

{#if page.url.searchParams.has(COMMANDS_LEFT)}
  <p class="notice" data-info role="status">
    The workflow is deleted. Warning: Discord may still show its commands. Textile tries again the next time any of the
    bot's workflows is enabled, disabled, or deleted.
  </p>
{/if}

<dl class="panel stats">
  <div>
    <dt>Workflows running</dt>
    <dd>{running} <span class="of">of {data.workflows.length}</span></dd>
  </div>
  <div>
    <dt>Failed runs</dt>
    <dd data-failed={failed > 0 || undefined}>{failed} <span class="of">of the last {data.runs.length}</span></dd>
  </div>
  <div>
    <dt>Last run</dt>
    <dd class="when">{#if lastRun === undefined}None yet{:else}<time datetime={lastRun.receivedAt}>{when(lastRun.receivedAt)}</time>{/if}</dd>
  </div>
  <div>
    <dt>Secrets</dt>
    <dd>{data.secrets.length}</dd>
  </div>
</dl>

<section class="panel" aria-labelledby="workflows">
  <div class="panel-head"><h2 class="panel-title" id="workflows">Workflows</h2></div>
  {#if data.workflows.length === 0}
    <p class="panel-empty">
      No workflows yet. Your agent publishes them with <code class="prose-code">discord_workflow_publish</code>.
    </p>
  {:else}
    <div class="scroll">
      <table class="facts">
        <thead>
          <tr><th scope="col">Name</th><th scope="col">Revision</th><th scope="col">Triggers</th></tr>
        </thead>
        <tbody>
          {#each data.workflows as workflow (workflow.name)}
            {@const fired = triggers(workflow)}
            <tr>
              <td><a class="mono name row-link" href="{base}/workflows/{workflow.name}">{workflow.name}</a></td>
              <td class="nowrap side">
                {#if workflow.enabled === null}
                  <span class="muted">Disabled</span>
                {:else}
                  {workflow.enabled.revision} running
                {/if}
                {#if workflow.latestRevision !== workflow.enabled?.revision}
                  <span class="muted"> · {workflow.latestRevision} not enabled</span>
                {/if}
              </td>
              <td class="mono muted">{fired.join(', ')}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>

<div class="pair">
  <section class="panel" aria-labelledby="runs">
    <div class="panel-head">
      <h2 class="panel-title" id="runs">Recent runs</h2>
      {#if data.runs.length > RUNS_SHOWN}<a class="panel-link" href="{base}/runs">All runs</a>{/if}
    </div>
    {#if data.runs.length === 0}
      <p class="panel-empty">No runs in the last 7 days.</p>
    {:else}
      <div class="scroll">
        <table class="facts">
          <tbody>
            {#each data.runs.slice(0, RUNS_SHOWN) as run (run.id)}
              <tr>
                <td><a class="mono name row-link" href="{base}/workflows/{run.workflowName}">{run.workflowName}</a></td>
                <td class="mono muted">{run.event}</td>
                <td class="nowrap side" data-failed={run.outcome !== 'completed' || undefined}>{OUTCOMES[run.outcome]}</td>
                <td class="end muted">{took(run.receivedAt, run.finishedAt)}</td>
                <td class="end muted"><time datetime={run.receivedAt}>{when(run.receivedAt)}</time></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>

  <section class="panel" aria-labelledby="activity">
    <div class="panel-head">
      <h2 class="panel-title" id="activity">Activity</h2>
      {#if data.changes.length > CHANGES_SHOWN}<a class="panel-link" href="{base}/activity">All activity</a>{/if}
    </div>
    {#if data.changes.length === 0}
      <p class="panel-empty">No changes yet.</p>
    {:else}
      <ul class="changes">
        {#each data.changes.slice(0, CHANGES_SHOWN) as change, at (at)}
          <li>
            <span>{described(change, data.viewer)}</span>
            <time class="at" datetime={change.at}>{when(change.at)}</time>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>

<!-- Last, so shards coming and going move nothing below them. -->
<section class="panel" aria-labelledby="shards">
  <div class="panel-head"><h2 class="panel-title" id="shards">Shards</h2></div>
  <ul class="shards">
    {#each shards as shard, id (id)}
      <li><span>Shard {id}</span><span class="muted">{shardState(shard)}</span></li>
    {:else}
      <li class="muted">None running.</li>
    {/each}
  </ul>
</section>

<style>
  .identity {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem 1rem;
  }
  /* As tall as its buttons, whatever it holds. */
  .presence {
    display: flex;
    align-items: center;
    min-height: 2.75rem;
    margin-left: auto;
    color: var(--muted);
  }
  .presence form {
    display: flex;
    gap: 0.75rem;
  }
  @media (max-width: 40rem) {
    .presence {
      flex-basis: 100%;
    }
  }
  .shards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr));
  }
  .shards li {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.75rem 1rem;
    border-right: 1px solid var(--rule);
    border-bottom: 1px solid var(--rule);
    margin: 0 -1px -1px 0;
    font-variant-numeric: tabular-nums;
  }
  .shards .muted {
    color: var(--muted);
  }
  .avatar {
    flex: none;
    width: 3rem;
    height: 3rem;
    border-radius: 50%;
    background: var(--sunken);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 1rem;
    margin-top: 0.25rem;
  }
  .meta :global(.state) {
    font-size: 0.875rem;
  }
  .id {
    color: var(--muted);
    font-family: var(--font-code);
    font-size: 0.8125rem;
  }
  .stats {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
    margin-top: 1.5rem;
  }
  .stats > div {
    padding: 1rem;
    border-right: 1px solid var(--rule);
    border-bottom: 1px solid var(--rule);
    margin: 0 -1px -1px 0;
  }
  .stats dt {
    color: var(--muted);
    font-size: 0.8125rem;
  }
  .stats dd {
    margin-top: 0.25rem;
    color: var(--ink);
    font-size: 1.5rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.02em;
  }
  .stats dd.when {
    font-size: 1rem;
    line-height: 2.25rem;
  }
  .of {
    color: var(--muted);
    font-size: 0.875rem;
    font-weight: 400;
    letter-spacing: 0;
  }
  [data-failed] {
    color: var(--refused);
  }
  .stats dd[data-failed] .of {
    color: var(--muted);
  }
  @media (max-width: 40rem) {
    .stats {
      grid-template-columns: 1fr 1fr;
    }
    .stats > div {
      padding: 0.75rem 1rem;
    }
    .stats dd {
      margin-top: 0;
      font-size: 1.25rem;
    }
    .stats dd.when {
      line-height: 1.875rem;
    }
  }
  section.panel {
    margin-top: 1.5rem;
  }
  .pair {
    display: grid;
    gap: 0 1.5rem;
  }
  @media (min-width: 64rem) {
    .pair {
      grid-template-columns: 3fr 2fr;
      align-items: start;
    }
  }
  .scroll {
    overflow-x: auto;
  }
  .name {
    color: var(--ink);
    font-weight: 550;
    text-decoration: none;
  }
  .name:hover {
    text-decoration: underline;
  }
  .nowrap {
    white-space: nowrap;
  }
  .changes li {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.25rem 1rem;
    padding: 0.625rem 1rem;
    border-bottom: 1px solid var(--rule);
  }
  .changes li:last-child {
    border-bottom: none;
  }
  .at {
    color: var(--muted);
    font-size: 0.8125rem;
    white-space: nowrap;
  }
</style>
