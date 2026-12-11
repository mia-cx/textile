<script lang="ts">
import { enhance } from '$app/forms'
import Code from '$lib/components/Code.svelte'
import { by, took, VIEW_ONLY, when } from '$lib/dashboard'
import { pending } from '$lib/pending.svelte'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()
const submitting = changes.submit
const busy = $derived(changes.busy)

/** A stored value as the page shows it to edit: pretty JSON, or as stored should it not parse. */
const pretty = (value: string) => {
  try {
    return JSON.stringify(JSON.parse(value), null, 2)
  } catch {
    return value
  }
}
/** The key the next page of stored values starts after. */
const lastKey = $derived(data.values.values.at(-1)?.key)

const OUTCOMES = {
  completed: 'Completed',
  threw: 'Threw',
  timed_out: 'Timed out',
  crashed: 'Crashed',
  skipped: 'Skipped',
} as const

const running = $derived(data.workflow.enabled?.revision)
const canChange = $derived(data.bot.role === 'manage')
</script>

{#snippet notice(where: string)}
  {#if form?.where === where && 'refused' in form}
    <p class="notice" data-refused role="alert">{form.refused}</p>
  {:else if form?.where === where && 'done' in form}
    <p class="notice" role="status">{form.done}</p>
  {/if}
{/snippet}

<svelte:head>
  <title>{data.workflow.name} | Textile</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<section class="page dashboard">
  <a class="back-link" href="/dashboard/{data.bot.id}">{data.bot.name ?? 'Unnamed bot'}</a>
  <h1 class="page-title">{data.workflow.name}</h1>
  <div class="state">
    <p class="status">{running === undefined ? 'Disabled' : `Revision ${running} running`}</p>
    {#if running !== undefined && canChange}
      <form method="POST" action="?/disable" use:enhance={submitting}>
        <button class="button button-secondary button-compact" disabled={busy}>Disable</button>
      </form>
    {/if}
  </div>
  {#if data.routeUrl !== null}
    <p class="route">HTTP route <code>{data.routeUrl}</code></p>
  {/if}
  {#if !canChange}
    <p class="notice" data-info>{VIEW_ONLY}</p>
  {/if}
  {@render notice('workflow')}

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
  {#if data.revision.revision !== running && canChange}
    <form method="POST" action="?/enable" class="run" use:enhance={submitting}>
      <input type="hidden" name="revision" value={data.revision.revision} />
      <button class="button button-primary button-compact" disabled={busy}>
        {running !== undefined && data.revision.revision < running ? 'Roll back to' : 'Run'} revision {data.revision.revision}
      </button>
    </form>
  {/if}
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

  {#if data.schedules.length > 0 || form?.where === 'schedules'}
    <h2 class="heading">Scheduled</h2>
    <p class="lede">Work it scheduled with <code class="prose-code">schedule()</code>, soonest first.</p>
    {@render notice('schedules')}
    <ul class="rows" aria-label="Scheduled">
      {#each data.schedules as scheduled (scheduled.id)}
        <li class="row line">
          <span class="key">{scheduled.handler}</span>
          <span class="facts">
            {scheduled.cron === null ? 'Once' : `cron ${scheduled.cron}`}, next
            <time datetime={scheduled.dueAt}>{when(scheduled.dueAt)}</time> · {scheduled.payloadBytes} bytes of payload
          </span>
          {#if canChange}
            <form method="POST" action="?/cancelSchedule" use:enhance={submitting}>
              <input type="hidden" name="id" value={scheduled.id} />
              <button class="button button-secondary button-compact" disabled={busy}>Cancel</button>
            </form>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <h2 class="heading" id="values">Stored values</h2>
  <p class="lede">
    What it keeps with <code class="prose-code">kv</code>, by key. Values are JSON; editing one changes what its next
    run reads.
  </p>
  {@render notice('values')}
  {#if data.values.values.length === 0 && data.after === null}
    <p class="empty">Nothing stored yet.</p>
  {:else}
    <ul class="rows" aria-label="Stored values">
      {#each data.values.values as stored (stored.key)}
        <li class="row">
          <details>
            <summary>
              <span class="key">{stored.key}</span>
              <span class="preview">{stored.value}</span>
            </summary>
            {#if canChange}
              <form method="POST" action="?/setValue" class="value-form" use:enhance={submitting}>
                <input type="hidden" name="key" value={stored.key} />
                <label class="field-label" for="value-{stored.key}">Value of {stored.key}</label>
                <textarea class="input" id="value-{stored.key}" name="value" rows="6" spellcheck="false">{pretty(stored.value)}</textarea>
                <div class="actions">
                  <button class="button button-primary button-compact" disabled={busy}>Save</button>
                  <button class="button button-danger button-compact" formaction="?/deleteValue" disabled={busy}>Delete</button>
                </div>
              </form>
            {:else}
              <pre class="output">{pretty(stored.value)}</pre>
            {/if}
          </details>
        </li>
      {/each}
    </ul>
    {#if data.values.more || data.after !== null}
      <p class="pages">
        {#if data.after !== null}<a href="?#values" data-sveltekit-noscroll>First page</a>{/if}
        {#if data.values.more && lastKey !== undefined}
          <a href="?after={encodeURIComponent(lastKey)}#values" data-sveltekit-noscroll>Next page</a>
        {/if}
      </p>
    {/if}
  {/if}
  {#if canChange}
    <details class="add" open={form?.where === 'values' && 'refused' in form}>
      <summary>Store a value</summary>
      <form method="POST" action="?/setValue" class="value-form" use:enhance={submitting}>
        <label class="field-label" for="new-key">Key</label>
        <input class="input key-input" id="new-key" name="key" required maxlength="512" spellcheck="false" autocomplete="off" value={form?.where === 'values' && 'key' in form ? form.key : ''} />
        <label class="field-label" for="new-value">Value, as JSON</label>
        <textarea class="input" id="new-value" name="value" rows="4" required spellcheck="false" placeholder={'{ "count": 0 }'}>{form?.where === 'values' && 'value' in form ? form.value : ''}</textarea>
        <div class="actions">
          <button class="button button-primary button-compact" disabled={busy}>Store</button>
        </div>
      </form>
    </details>

    <details class="danger">
      <summary>Delete this workflow</summary>
      <p>
        Deleting stops it and removes every revision, its stored state, and its run logs. Its history in the change
        log stays. This can't be undone.
      </p>
      <form method="POST" action="?/delete" use:enhance={submitting}>
        <button class="button button-danger button-compact" disabled={busy}>Delete {data.workflow.name}</button>
      </form>
    </details>
  {/if}
</section>

<style>
  .page-title {
    font-family: var(--font-code);
    font-size: clamp(2rem, 1.4rem + 2.4vw, 3.5rem);
    letter-spacing: -0.03em;
    overflow-wrap: anywhere;
  }
  .state {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
    margin-top: 0.75rem;
  }
  .status {
    color: var(--text);
  }
  .run {
    margin-top: 1rem;
  }
  .danger {
    margin-top: 3.5rem;
    padding-top: 1rem;
    border-top: 1px solid var(--rule);
  }
  .danger > summary {
    color: var(--refused);
    font-weight: 550;
  }
  .danger p {
    margin-top: 0.5rem;
    max-width: 40rem;
  }
  .danger form {
    margin-top: 1rem;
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
  .route {
    margin-top: 0.75rem;
    color: var(--muted);
    font-size: 0.9375rem;
    overflow-wrap: anywhere;
  }
  .route code {
    margin-left: 0.5rem;
    color: var(--ink);
    font-family: var(--font-code);
    font-size: 0.875rem;
  }
  .lede {
    margin-top: 0.5rem;
    max-width: 40rem;
    color: var(--text);
  }
  /* A row of facts with its action at the end. */
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 1rem;
  }
  .line .facts {
    flex: 1;
  }
  .key {
    color: var(--ink);
    font-family: var(--font-code);
    font-size: 0.9375rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  /* A value at a glance: one line, cut short, in full once opened. */
  .preview {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-family: var(--font-code);
    font-size: 0.8125rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .value-form {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin-block: 0.75rem;
  }
  .value-form .field-label:not(:first-of-type) {
    margin-top: 0.5rem;
  }
  .key-input {
    font-family: var(--font-code);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.5rem;
  }
  .pages {
    display: flex;
    gap: 1.5rem;
    margin-top: 1rem;
  }
  .add {
    margin-top: 1.5rem;
  }
  .add > summary {
    color: var(--accent-text);
    font-weight: 550;
  }
</style>
