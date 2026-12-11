<script lang="ts">
import Code from '$lib/components/Code.svelte'
import { by, took, when } from '$lib/dashboard'
import type { PageProps } from './$types'

let { data }: PageProps = $props()

const OUTCOMES = {
  completed: 'Completed',
  threw: 'Threw',
  timed_out: 'Timed out',
  crashed: 'Crashed',
  skipped: 'Skipped',
} as const

const running = $derived(data.workflow.enabled?.revision)
</script>

<svelte:head>
  <title>{data.workflow.name} | Textile</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<section class="page dashboard">
  <a class="back-link" href="/dashboard/{data.bot.id}">{data.bot.name ?? 'Unnamed bot'}</a>
  <h1 class="page-title">{data.workflow.name}</h1>
  <p class="status">{running === undefined ? 'Disabled' : `Revision ${running} running`}</p>

  <h2 class="heading">Source</h2>
  <nav aria-label="Revisions">
    <ul class="revisions">
      {#each data.revisions as kept (kept.revision)}
        <li>
          <a
            class="revision"
            href="?revision={kept.revision}"
            aria-current={kept.revision === data.revision.revision ? 'page' : undefined}
            data-sveltekit-noscroll
          >
            Revision {kept.revision}{#if kept.revision === running}<span class="running">· running</span>{/if}
          </a>
        </li>
      {/each}
    </ul>
  </nav>
  <p class="published">
    Published by {by(data.revision.publishedBy, data.viewer)} on <time datetime={data.revision.publishedAt}>{when(data.revision.publishedAt)}</time>{#if data.revision.packages.length > 0}, with
      <span class="packages">{data.revision.packages.join(', ')}</span>{/if}.
  </p>
  <div class="source">
    <Code source={data.revision.source} label="Revision {data.revision.revision}'s source" />
  </div>

  <h2 class="heading">Recent runs</h2>
  {#if data.runs.length === 0}
    <p class="empty">No runs yet.</p>
  {:else}
    <ul class="rows runs" aria-label="Recent runs">
      {#each data.runs as run (run.id)}
        <li class="row">
          <details>
            <summary>
              <span class="outcome" data-failed={run.outcome !== 'completed' || undefined}>{OUTCOMES[run.outcome]}</span>
              <span class="event">{run.event}</span>
              <span class="facts">
                Revision {run.revision} · <time datetime={run.receivedAt}>{when(run.receivedAt)}</time> · {took(run.receivedAt, run.finishedAt)}
              </span>
            </summary>
            {#if run.error}
              <pre class="output error">{run.error}</pre>
            {/if}
            {#if run.logs.length > 0}
              <pre class="output">{run.logs.join('\n')}</pre>
            {:else if !run.error}
              <p class="quiet">It logged nothing.</p>
            {/if}
          </details>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .page-title {
    font-family: var(--font-code);
    font-size: clamp(2rem, 1.4rem + 2.4vw, 3.5rem);
    letter-spacing: -0.03em;
    overflow-wrap: anywhere;
  }
  .status {
    margin-top: 0.75rem;
    color: var(--text);
  }
  .heading {
    margin-top: 3.5rem;
    color: var(--ink);
    font-size: 1.5rem;
    font-weight: 600;
    letter-spacing: -0.02em;
  }
  .revisions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 1rem;
  }
  .revision {
    display: inline-flex;
    align-items: center;
    gap: 0.3em;
    min-height: 2.75rem;
    padding-inline: 1rem;
    border: 1px solid var(--rule-strong);
    border-radius: var(--radius-pill);
    color: var(--text);
    font-size: 0.9375rem;
    text-decoration: none;
  }
  .revision:hover {
    border-color: var(--ink);
  }
  /* The revision shown is ringed, not only coloured. */
  .revision[aria-current="page"] {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
    color: var(--ink);
  }
  .running {
    color: var(--muted);
  }
  .published {
    margin-top: 1rem;
    color: var(--muted);
    font-size: 0.9375rem;
  }
  .packages {
    font-family: var(--font-code);
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }
  .source {
    margin-top: 1rem;
  }
  .empty {
    margin-top: 1rem;
  }
  .rows {
    margin-top: 1rem;
  }
  /* A run's summary is its own 44px target, so its row needs little padding of its own. */
  .runs .row {
    padding-block: 0.375rem;
  }
  .runs details[open] {
    padding-bottom: 0.75rem;
  }
  /* As flex, a summary loses the browser's marker, so it draws its own, turned when open. */
  summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 0.75rem;
    min-height: 2.75rem;
    cursor: pointer;
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary::before {
    /* Decoration: the expanded state is the details element's own, which screen readers announce. */
    content: "▸" / "";
    color: var(--muted);
    transition: rotate var(--duration-quick) var(--ease-out);
  }
  details[open] > summary::before {
    rotate: 90deg;
  }
  @media (prefers-reduced-motion: reduce) {
    summary::before {
      transition: none;
    }
  }
  .outcome {
    color: var(--ink);
    font-weight: 600;
  }
  .outcome[data-failed] {
    color: var(--refused);
  }
  .event {
    font-family: var(--font-code);
    font-size: 0.875rem;
  }
  .facts {
    color: var(--muted);
    font-size: 0.875rem;
  }
  .output {
    overflow-x: auto;
    margin-top: 0.75rem;
    padding: 0.875rem 1rem;
    border-radius: var(--radius-m);
    background: var(--code-bg);
    color: var(--code-text);
    font-family: var(--font-code);
    font-size: 0.8125rem;
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .output.error {
    color: var(--code-error);
  }
  .quiet {
    margin-top: 0.5rem;
    color: var(--muted);
    font-size: 0.9375rem;
  }
</style>
