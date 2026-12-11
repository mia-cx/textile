<script lang="ts">
import { enhance } from '$app/forms'
import Code from '$lib/components/Code.svelte'
import Rows from '$lib/components/Rows.svelte'
import { VIEW_ONLY, when } from '$lib/dashboard'
import { pending } from '$lib/pending.svelte'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()
const answer = $derived(form !== null && 'answer' in form ? form.answer : undefined)
</script>

<svelte:head>
  <title>Database · {data.bot.name ?? 'Unnamed bot'} | Textile</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<section class="page dashboard">
  <a class="back-link" href="/dashboard/{data.bot.id}">{data.bot.name ?? 'Unnamed bot'}</a>
  <h1 class="page-title">Database</h1>
  <p class="lede">
    The bot's own database, which its workflows share as <code class="prose-code">db</code>. Reads run at once; a write
    shows exactly what it will run, and changes nothing until you run it.
  </p>
  {#if data.bot.role === 'view'}
    <p class="notice" data-info>{VIEW_ONLY} Queries that only read still run.</p>
  {/if}

  {#if data.unavailable !== null}
    <p class="notice" data-refused role="alert">{data.unavailable}</p>
  {:else}
    <h2 class="heading">Tables</h2>
    {#if data.tables.length === 0}
      <p class="empty">No tables yet. A workflow or a query below creates them.</p>
    {:else}
      <nav aria-label="Tables">
        <ul class="pills">
          {#each data.tables as table (table.name)}
            <li>
              <a
                class="pill"
                href="?table={encodeURIComponent(table.name)}"
                aria-current={table.name === data.table?.name ? 'page' : undefined}
                data-sveltekit-noscroll>{table.name}</a
              >
            </li>
          {/each}
        </ul>
      </nav>
      {#if data.moreTables}
        <p class="empty">
          These are the first {data.tables.length.toLocaleString('en')} tables. Query
          <code class="prose-code">sqlite_master</code> below for the rest.
        </p>
      {/if}
    {/if}

    {#if data.table !== null}
      <details class="schema">
        <summary>How {data.table.name} is made</summary>
        <Code source={data.table.sql} label="{data.table.name}'s schema" />
      </details>
      {#if data.table.refused !== null}
        <p class="notice" data-refused role="alert">{data.table.refused}</p>
      {:else}
        {#if data.table.rows.length === 0}
          <p class="empty">{data.table.offset === 0 ? 'No rows yet.' : 'No rows this far.'}</p>
        {:else}
          <div class="result">
            <Rows rows={data.table.rows} label="Rows of {data.table.name}" />
          </div>
        {/if}
        <!-- A way back from any page past the first, even an empty one an old link led to. -->
        <p class="pages">
          {#if data.table.rows.length > 0}
            Rows {data.table.offset + 1} to {data.table.offset + data.table.rows.length}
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
  {/if}

  <h2 class="heading" id="query">Query</h2>
  <form method="POST" action="?/query#query" class="console" use:enhance={changes.submit}>
    <label class="field-label" for="sql">SQL</label>
    <textarea class="input" id="sql" name="sql" rows="5" spellcheck="false" required placeholder="SELECT * FROM scores ORDER BY score DESC LIMIT 10">{form?.sql ?? ''}</textarea>
    <div class="actions">
      <button class="button button-primary button-compact" disabled={changes.busy}>Run</button>
    </div>
  </form>

  {#if form !== null && 'refused' in form}
    <p class="notice" data-refused role="alert">{form.refused}</p>
  {:else if answer !== undefined && !answer.ran}
    <div class="preview" role="status">
      <p>
        This write changes nothing until you run it. It runs against
        {answer.database === null ? "a new database, the bot's first" : answer.database}:
      </p>
      <Code source={answer.sql} label="The write to run" />
      <form method="POST" action="?/commit#query" use:enhance={changes.submit}>
        <input type="hidden" name="sql" value={answer.sql} />
        <input type="hidden" name="previewToken" value={answer.previewToken} />
        <button class="button button-danger button-compact" disabled={changes.busy}>Run this write</button>
        <span class="expires">Until <time datetime={answer.expiresAt}>{when(answer.expiresAt)}</time></span>
      </form>
    </div>
  {:else if answer !== undefined}
    {#each answer.statements as statement, at (at)}
      <p class="facts" role="status">
        {statement.rowCount} {statement.rowCount === 1 ? 'row' : 'rows'}{#if statement.rowCount > statement.rows.length}, the first {statement.rows.length} shown{/if}
        · read {statement.rowsRead} · wrote {statement.rowsWritten} · {statement.durationMs} ms
      </p>
      {#if statement.rows.length > 0}
        <div class="result">
          <Rows rows={statement.rows} label="What the query returned" />
        </div>
      {/if}
    {/each}
  {/if}
</section>

<style>
  .lede {
    margin-top: 1rem;
    max-width: 40rem;
    color: var(--text);
  }
  .empty {
    margin-top: 1rem;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 1rem;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
    padding-inline: 1rem;
    border: 1px solid var(--rule-strong);
    border-radius: var(--radius-pill);
    color: var(--text);
    font-family: var(--font-code);
    font-size: 0.875rem;
    text-decoration: none;
  }
  .pill:hover {
    border-color: var(--ink);
  }
  /* The table shown is ringed, not only coloured. */
  .pill[aria-current="page"] {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
    color: var(--ink);
  }
  .schema {
    margin-top: 1.5rem;
  }
  .schema > summary {
    min-height: 2.75rem;
    display: flex;
    align-items: center;
    color: var(--accent-text);
    cursor: pointer;
  }
  .result {
    margin-top: 1rem;
  }
  .pages {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1.5rem;
    margin-top: 0.75rem;
    color: var(--muted);
    font-size: 0.875rem;
  }
  .console {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin-top: 1rem;
  }
  .actions {
    margin-top: 0.5rem;
  }
  .preview {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin-top: 1.5rem;
    padding: 1rem;
    border-left: 3px solid var(--refused);
    background: var(--sunken);
  }
  .preview form {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
  }
  .expires {
    color: var(--muted);
    font-size: 0.875rem;
  }
  .facts {
    margin-top: 1.5rem;
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
