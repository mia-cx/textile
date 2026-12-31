<script lang="ts">
import Code from '#lib/components/Code.svelte'
import Rows from '#lib/components/Rows.svelte'
import { when } from '#lib/dashboard.ts'
import { pending } from '#lib/pending.svelte.ts'
import { enhance } from '$app/forms'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()
const answer = $derived(form !== null && 'answer' in form ? form.answer : undefined)
</script>

<svelte:head>
  <title>Database | {data.bot.name ?? 'Unnamed bot'} | Textile</title>
</svelte:head>

<h1 class="console-title">Database</h1>
<p class="console-lede">
  The bot's own database, which its workflows share as <code class="prose-code">db</code>.
</p>

{#if data.unavailable !== null}
  <p class="notice" data-refused role="alert">{data.unavailable}</p>
{:else if data.tables.length === 0}
  <section class="panel" aria-label="Tables">
    <p class="panel-empty">No tables yet. A workflow or a query below creates them.</p>
  </section>
{:else}
  <div class="split">
    <section class="panel" aria-labelledby="tables">
      <div class="panel-head"><h2 class="panel-title" id="tables">Tables</h2></div>
      <ul class="pick-list">
        {#each data.tables as table (table.name)}
          <li>
            <a
              class="table-name"
              href="?table={encodeURIComponent(table.name)}"
              aria-current={table.name === data.table?.name ? 'page' : undefined}
              data-sveltekit-noscroll>{table.name}</a
            >
          </li>
        {/each}
      </ul>
      {#if data.moreTables}
        <p class="more">
          These are the first {data.tables.length.toLocaleString('en')} tables. Query
          <code class="prose-code">sqlite_master</code> below for the rest.
        </p>
      {/if}
    </section>

    {#if data.table !== null}
      <section class="panel framed" aria-labelledby="table">
        <div class="panel-head"><h2 class="panel-title table-name" id="table">{data.table.name}</h2></div>
        {#if data.table.refused !== null}
          <p class="notice" data-refused role="alert">{data.table.refused}</p>
        {:else}
          {#if data.table.rows.length === 0}
            <p class="panel-empty">{data.table.offset === 0 ? 'No rows yet.' : 'No rows this far.'}</p>
          {:else}
            <Rows rows={data.table.rows} label="Rows of {data.table.name}" />
          {/if}
          <!-- A way back from any page past the first, even an empty one an old link led to. -->
          {#if data.table.rows.length > 0 || data.table.offset > 0}
            <p class="pages">
              {#if data.table.rows.length > 0}
                <span>Rows {data.table.offset + 1} to {data.table.offset + data.table.rows.length}</span>
              {/if}
              {#if data.table.offset > 0}
                <a href="?table={encodeURIComponent(data.table.name)}&offset={Math.max(0, data.table.offset - 50)}" data-sveltekit-noscroll>Previous</a>
              {/if}
              {#if data.table.more}
                <a href="?table={encodeURIComponent(data.table.name)}&offset={data.table.offset + 50}" data-sveltekit-noscroll>Next</a>
              {/if}
            </p>
          {/if}
        {/if}
        <details class="schema">
          <summary>Schema</summary>
          <Code source={data.table.sql} label="{data.table.name}'s schema" />
        </details>
      </section>
    {/if}
  </div>
{/if}

<section class="panel framed" aria-labelledby="query">
  <div class="panel-head"><h2 class="panel-title" id="query">Query</h2></div>
  <form method="POST" action="?/query#query" class="panel-body console" use:enhance={changes.submit}>
    <label class="field-label" for="sql">SQL</label>
    <textarea class="input" id="sql" name="sql" rows="5" spellcheck="false" required placeholder="SELECT * FROM scores ORDER BY score DESC LIMIT 10">{form?.sql ?? ''}</textarea>
    <div class="actions">
      <button class="button button-primary button-compact" disabled={changes.busy}>Run</button>
      <span class="hint">
        {data.bot.role === 'view' ? 'Only queries that read run.' : 'A write shows what it will run first.'}
      </span>
    </div>
  </form>

  {#if form !== null && 'refused' in form}
    <p class="notice" data-refused role="alert">{form.refused}</p>
  {:else if answer !== undefined && !answer.ran}
    <div class="write" role="status">
      <p>
        This write changes nothing until you run it. It runs against
        {answer.database === null ? "a new database, the bot's first" : answer.database}:
      </p>
      <Code source={answer.sql} label="The write to run" />
      <form method="POST" action="?/commit#query" use:enhance={changes.submit}>
        <input type="hidden" name="sql" value={answer.sql} />
        <input type="hidden" name="previewToken" value={answer.previewToken} />
        <button class="button button-danger button-compact" disabled={changes.busy}>Run this write</button>
        <span class="hint">Until <time datetime={answer.expiresAt}>{when(answer.expiresAt)}</time></span>
      </form>
    </div>
  {:else if answer !== undefined}
    {#each answer.statements as statement, at (at)}
      <p class="ran" role="status">
        {statement.rowCount} {statement.rowCount === 1 ? 'row' : 'rows'}{#if statement.rowCount > statement.rows.length}, the first {statement.rows.length} shown{/if}
        · read {statement.rowsRead} · wrote {statement.rowsWritten} · {statement.durationMs} ms
      </p>
      {#if statement.rows.length > 0}
        <Rows rows={statement.rows} label="What the query returned" />
      {/if}
    {/each}
  {/if}
</section>

<style>
  .panel:not(.split > *) {
    margin-top: 1.5rem;
  }
  .panel .notice {
    margin: 1rem;
  }
  .table-name {
    font-family: var(--font-code);
    font-size: 0.8125rem;
  }
  .more,
  .pages,
  .ran,
  .hint {
    color: var(--muted);
    font-size: 0.875rem;
  }
  .more {
    padding: 0.75rem 1rem;
    border-top: 1px solid var(--rule);
  }
  /* The panel is the frame of the rows and code directly in it. */
  .framed > :global(.scroll),
  .schema > :global(.code) {
    border-width: 0;
    border-radius: 0;
  }
  .framed > :global(.scroll:focus-visible) {
    outline-offset: -2px;
  }
  .framed > :global(.scroll) :global(:is(th, td):first-child) {
    padding-left: 1rem;
  }
  .pages {
    display: flex;
    flex-wrap: wrap;
    gap: 0 1.5rem;
    padding: 0 1rem;
    border-top: 1px solid var(--rule);
  }
  .pages > * {
    padding-block: 0.75rem;
  }
  .schema {
    border-top: 1px solid var(--rule);
  }
  .schema > summary {
    min-height: 2.75rem;
    padding: 0.625rem 1rem;
    color: var(--accent-text);
    cursor: pointer;
  }
  .console {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .console .input {
    font-family: var(--font-code);
    font-size: 0.8125rem;
  }
  .actions,
  .write form {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
  }
  .actions {
    margin-top: 0.5rem;
  }
  .write {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    border-top: 1px solid var(--rule);
    background: var(--sunken);
  }
  .ran {
    padding: 0.75rem 1rem;
    border-block: 1px solid var(--rule);
  }
</style>
