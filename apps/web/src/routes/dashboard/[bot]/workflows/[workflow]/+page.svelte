<script lang="ts">
import Code from '#lib/components/Code.svelte'
import FactList from '#lib/components/FactList.svelte'
import { by, OUTCOMES, ranAs, revisionFacts, shortCommit, took, when } from '#lib/dashboard.ts'
import { pending } from '#lib/pending.svelte.ts'
import { enhance } from '$app/forms'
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

const running = $derived(data.workflow.enabled?.revision)
const canChange = $derived(data.bot.role === 'manage')
/** Who published the revision on show: a person, or the commit a trusted repository deployed. */
const publisher = $derived(
  data.revision.commit
    ? `${shortCommit(data.revision.commit)} from GitHub`
    : by(data.revision.publishedBy, data.viewer),
)
</script>

{#snippet notice(where: string)}
  {#if form?.where === where && 'refused' in form}
    <p class="notice" data-refused role="alert">{form.refused}</p>
  {:else if form?.where === where && 'done' in form}
    <p class="notice" role="status">{form.done}</p>
    {#if 'warning' in form && form.warning}<p class="notice" data-info role="status">Warning: {form.warning}</p>{/if}
  {/if}
{/snippet}

<svelte:head>
  <title>{data.workflow.name} | {data.bot.name ?? 'Unnamed bot'} | Textile</title>
</svelte:head>

<a class="back-link" href="/dashboard/{data.bot.id}">Overview</a>
<header class="head">
  <div>
    <h1 class="console-title workflow-title">{data.workflow.name}</h1>
    <p class="status">{running === undefined ? 'Disabled' : `Revision ${running} running`}</p>
  </div>
  {#if running !== undefined && canChange}
    <form method="POST" action="?/disable" use:enhance={submitting}>
      <button class="button button-secondary button-compact" disabled={busy}>Disable</button>
    </form>
  {/if}
</header>
{#if data.routeUrl !== null}
  <p class="route">HTTP route <code>{data.routeUrl}</code></p>
{/if}
{@render notice('workflow')}

<div class="split">
  <section class="panel" aria-labelledby="revisions">
    <div class="panel-head"><h2 class="panel-title" id="revisions">Revisions</h2></div>
    <ul class="pick-list">
      {#each data.revisions as kept (kept.revision)}
        <li>
          <a
            href="?revision={kept.revision}"
            aria-current={kept.revision === data.revision.revision ? 'page' : undefined}
            data-sveltekit-noscroll
          >
            Revision {kept.revision}{#if kept.revision === running}<span class="muted">, running</span>{/if}
            <time class="when" datetime={kept.publishedAt}>{when(kept.publishedAt)}</time>
          </a>
        </li>
      {/each}
    </ul>
  </section>

  <section class="panel source" aria-labelledby="source">
    <div class="panel-head">
      <h2 class="panel-title" id="source">Revision {data.revision.revision}</h2>
      {#if data.revision.revision !== running && canChange}
        <form method="POST" action="?/enable" use:enhance={submitting}>
          <input type="hidden" name="revision" value={data.revision.revision} />
          <button class="button button-primary button-compact" disabled={busy}>
            {running !== undefined && data.revision.revision < running ? 'Roll back to' : 'Run'} revision {data.revision.revision}
          </button>
        </form>
      {/if}
    </div>
    <p class="published">
      Published by {publisher}{#if data.revision.client !== null}{' '}through <bdi>{data.revision.client}</bdi>{/if} on <time datetime={data.revision.publishedAt}>{when(data.revision.publishedAt)}</time>{#if data.revision.packages.length > 0}, with
        <span class="packages">{data.revision.packages.join(', ')}</span>{/if}.
    </p>
    <div class="limit"><FactList label="What it runs on and may use" facts={revisionFacts(data.revision)} /></div>
    <Code source={data.revision.source} label="Revision {data.revision.revision}'s source" />
  </section>
</div>

<section class="panel" aria-labelledby="runs">
  <div class="panel-head"><h2 class="panel-title" id="runs">Recent runs</h2></div>
  {#if data.runs.length === 0}
    <p class="panel-empty">No runs yet.</p>
  {:else}
    <ul aria-labelledby="runs">
      {#each data.runs as run (run.id)}
        <li class="row">
          <details>
            <summary>
              <span class="outcome" data-failed={run.outcome !== 'completed' || undefined}>{OUTCOMES[run.outcome]}</span>
              <span class="event">{run.event}</span>
              <span class="detail">
                Revision {ranAs(run)} · <time datetime={run.receivedAt}>{when(run.receivedAt)}</time> · {took(run.receivedAt, run.finishedAt)}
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

{#if data.schedules.length > 0 || form?.where === 'schedules'}
  <section class="panel" aria-labelledby="scheduled">
    <div class="panel-head"><h2 class="panel-title" id="scheduled">Scheduled</h2></div>
    {@render notice('schedules')}
    <ul aria-labelledby="scheduled">
      {#each data.schedules as scheduled (scheduled.id)}
        <li class="row line">
          <span class="key">{scheduled.handler}</span>
          <span class="detail">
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
  </section>
{/if}

<section class="panel" aria-labelledby="values">
  <div class="panel-head"><h2 class="panel-title" id="values">Stored values</h2></div>
  {@render notice('values')}
  {#if data.values.values.length === 0 && data.after === null}
    <p class="panel-empty">Nothing stored yet. The workflow keeps values with <code class="prose-code">kv</code>.</p>
  {:else}
    <ul aria-labelledby="values">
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
  {/if}
</section>

{#if canChange}
  <section class="panel" aria-labelledby="delete">
    <div class="panel-head"><h2 class="panel-title" id="delete">Delete workflow</h2></div>
    <div class="panel-body delete">
      <p>
        Deleting stops it and removes every revision, its stored values, and its run logs. The bot's activity keeps its
        history. This can't be undone.
      </p>
      <form method="POST" action="?/delete" use:enhance={submitting}>
        <button class="button button-danger button-compact" disabled={busy}>Delete {data.workflow.name}</button>
      </form>
    </div>
  </section>
{/if}

<style>
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem 1rem;
  }
  .workflow-title {
    font-family: var(--font-code);
  }
  .status,
  .muted,
  .detail,
  .published,
  .route,
  .quiet {
    color: var(--muted);
  }
  .status {
    margin-top: 0.25rem;
  }
  .route {
    margin-top: 0.75rem;
    overflow-wrap: anywhere;
  }
  .route code {
    margin-left: 0.5rem;
    color: var(--ink);
    font-family: var(--font-code);
    font-size: 0.8125rem;
  }
  section.panel:not(.split > *) {
    margin-top: 1.5rem;
  }
  .panel .notice {
    margin: 1rem;
  }
  .when {
    display: block;
    color: var(--muted);
    font-size: 0.8125rem;
  }
  .published {
    overflow-wrap: anywhere;
    padding: 0.75rem 1rem;
    font-size: 0.875rem;
  }
  .limit {
    padding: 0 1rem 0.75rem;
  }
  .limit:empty {
    display: none;
  }
  .packages {
    font-family: var(--font-code);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }
  /* The panel is the code's frame, and a long source scrolls inside it. */
  .source :global(.code) {
    border-width: 1px 0 0;
    border-radius: 0;
  }
  .source :global(pre) {
    max-height: 36rem;
    padding-inline: 1rem;
    overflow: auto;
  }
  .source .panel-head {
    flex-wrap: wrap;
    padding-block: 0.375rem;
  }
  /* A run's or value's summary is its own 44px target, so its row adds little padding. */
  .row {
    padding: 0.125rem 1rem;
    border-bottom: 1px solid var(--rule);
  }
  .row:last-child {
    border-bottom: none;
  }
  .row details[open] {
    padding-bottom: 0.875rem;
  }
  /* As flex, a summary loses the browser's marker, so it draws its own, turned when open. */
  summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0 0.75rem;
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
    min-width: 5.5rem;
    color: var(--ink);
    font-weight: 550;
  }
  .outcome[data-failed] {
    color: var(--refused);
  }
  .event {
    flex: 1;
    font-family: var(--font-code);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }
  .detail {
    font-size: 0.8125rem;
  }
  .output {
    overflow-x: auto;
    margin-top: 0.5rem;
    padding: 0.75rem 1rem;
    border-radius: var(--radius-s);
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
    font-size: 0.875rem;
  }
  /* A row of facts with its action at the end. */
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 1rem;
    padding-block: 0.5rem;
  }
  .line .detail {
    flex: 1;
  }
  .key {
    color: var(--ink);
    font-family: var(--font-code);
    font-size: 0.8125rem;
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
    margin-block: 0.5rem;
  }
  .value-form .field-label:not(:first-of-type) {
    margin-top: 0.5rem;
  }
  /* Facts take a second line: a run's in line with its outcome, a scheduled call's under its name and action. */
  @media (max-width: 40rem) {
    summary {
      padding-block: 0.5rem;
    }
    summary .detail {
      flex-basis: 100%;
      padding-left: 1.5rem;
    }
    .event {
      text-align: right;
    }
    .line .key {
      flex: 1;
    }
    .line .detail {
      flex-basis: 100%;
      order: 1;
    }
    .route code {
      display: block;
      margin-left: 0;
    }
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
    padding: 0 1rem;
    border-top: 1px solid var(--rule);
  }
  .pages a {
    padding-block: 0.625rem;
  }
  .add {
    padding: 0.125rem 1rem;
    border-top: 1px solid var(--rule);
    background: var(--sunken);
  }
  .add > summary {
    color: var(--accent-text);
    font-weight: 550;
  }
  .delete {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }
  .delete p {
    flex: 1 1 20rem;
    max-width: 44rem;
  }
</style>
