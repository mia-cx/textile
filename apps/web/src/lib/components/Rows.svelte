<script lang="ts">
/**
 * Rows a database returned, as a table: one column per name, in the order they first appear, and each cell as SQLite
 * holds it, NULL said in words. A table wider than its panel scrolls sideways, so keyboard users can focus it.
 */
let { rows, label }: { rows: ReadonlyArray<Record<string, unknown>>; label: string } = $props()

const columns = $derived([...new Set(rows.flatMap((row) => Object.keys(row)))])

const shown = (value: unknown) =>
  value === null || value === undefined
    ? null
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value)
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="scroll" tabindex="0" role="region" aria-label={label}>
  <table>
    <thead>
      <tr>
        {#each columns as column (column)}<th scope="col">{column}</th>{/each}
      </tr>
    </thead>
    <tbody>
      {#each rows as row, at (at)}
        <tr>
          {#each columns as column (column)}
            {@const value = shown(row[column])}
            <td>{#if value === null}<span class="null">NULL</span>{:else}{value}{/if}</td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  .scroll {
    overflow-x: auto;
    border: 1px solid var(--rule);
    border-radius: var(--radius-m);
  }
  .scroll:focus-visible {
    outline-offset: 2px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-family: var(--font-code);
    font-size: 0.8125rem;
  }
  th,
  td {
    padding: 0.5rem 0.75rem;
    border-bottom: 1px solid var(--rule);
    text-align: left;
    vertical-align: top;
    white-space: pre-wrap;
    /* Not `anywhere`: a narrow table scrolls rather than splitting an ID over lines. */
    overflow-wrap: break-word;
    max-width: 24rem;
  }
  th {
    background: var(--sunken);
    color: var(--ink);
    font-weight: 600;
    white-space: nowrap;
  }
  tbody tr:last-child td {
    border-bottom: none;
  }
  td {
    color: var(--text);
  }
  .null {
    color: var(--muted);
  }
</style>
