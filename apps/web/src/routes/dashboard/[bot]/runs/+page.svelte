<script lang="ts">
import { OUTCOMES, ranAs, took, when } from '#lib/dashboard.ts'
import type { PageProps } from './$types'

let { data }: PageProps = $props()

const base = $derived(`/dashboard/${data.bot.id}`)
</script>

<svelte:head>
  <title>Runs | {data.bot.name ?? 'Unnamed bot'} | Textile</title>
</svelte:head>

<h1 class="console-title">Runs</h1>
<p class="console-lede">
  The newest runs across the bot's workflows, kept 7 days. A workflow's own page shows each run's logs and error.
</p>

<section class="panel" aria-label="Runs">
  {#if data.runs.length === 0}
    <p class="panel-empty">No runs in the last 7 days.</p>
  {:else}
    <div class="scroll">
      <table class="facts">
        <thead>
          <tr>
            <th scope="col">Workflow</th>
            <th scope="col">Revision</th>
            <th scope="col">Event</th>
            <th scope="col">Outcome</th>
            <th scope="col" class="end">Took</th>
            <th scope="col" class="end">Received</th>
          </tr>
        </thead>
        <tbody>
          {#each data.runs as run (run.id)}
            <tr>
              <td><a class="mono name row-link" href="{base}/workflows/{run.workflowName}">{run.workflowName}</a></td>
              <td class="muted" data-label="Revision">{ranAs(run)}</td>
              <td class="mono muted">{run.event}</td>
              <td class="nowrap side" data-failed={run.outcome !== 'completed' || undefined}>
                <span class="outcome">{OUTCOMES[run.outcome]}</span>
                {#if run.error !== null}<span class="error">{run.error}</span>{/if}
              </td>
              <td class="end muted">{took(run.receivedAt, run.finishedAt)}</td>
              <td class="end muted"><time datetime={run.receivedAt}>{when(run.receivedAt)}</time></td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>

<style>
  .panel {
    margin-top: 1.5rem;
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
  [data-failed] {
    color: var(--refused);
  }
  /* The error's first line, beside the outcome; the workflow's page has the rest. */
  .error {
    display: block;
    max-width: 28rem;
    overflow: hidden;
    color: var(--muted);
    font-family: var(--font-code);
    font-size: 0.8125rem;
    text-overflow: ellipsis;
  }
  /* On a phone the error takes a line of its own, under the run's facts. */
  @media (max-width: 40rem) {
    .side {
      display: contents;
    }
    .outcome {
      order: 1;
    }
    .error {
      flex-basis: 100%;
      order: 4;
      max-width: 100%;
    }
  }
</style>
