<script lang="ts">
import FactList from '#lib/components/FactList.svelte'
import { by, limitFacts, runningLimit, when } from '#lib/dashboard.ts'
import { pending } from '#lib/pending.svelte.ts'
import { enhance } from '$app/forms'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

const changes = pending()
const canChange = $derived(data.bot.role === 'manage')

/** What the form starts with: what was typed when it was refused, else what the bot's workflows have now. */
const typed = $derived.by(() => {
  if (form !== null && 'typed' in form && form.typed !== undefined) return form.typed
  const { grants, secrets, database, public: isPublic } = runningLimit(data.workflows)
  return {
    repository: '',
    branch: 'main',
    workflow: 'deploy.yml',
    families: grants.families.join(' '),
    operations: grants.operations.join(' '),
    hosts: grants.hosts.join(' '),
    agents: grants.agents.join(' '),
    secrets: secrets.join(' '),
    database,
    public: isPublic,
  }
})

/** The kinds of names a limit lists, as the form asks for them. */
const KINDS = [
  { name: 'families', label: 'Families' },
  { name: 'operations', label: 'Operations' },
  { name: 'hosts', label: 'Hosts' },
  { name: 'agents', label: 'Agents' },
  { name: 'secrets', label: 'Secrets' },
] as const
</script>

<svelte:head>
  <title>Deploys | {data.bot.name ?? 'Unnamed bot'} | Textile</title>
</svelte:head>

<h1 class="console-title">Deploys</h1>
<p class="console-lede">
  GitHub repositories whose Actions may publish and run this bot's workflows.
  <a href="/docs/github/">Set up deploys</a>
</p>

{#if form !== null && 'refused' in form}
  <p class="notice" data-refused role="alert">{form.refused}</p>
{:else if form !== null && 'done' in form}
  <p class="notice" role="status">{form.done}</p>
{/if}

<section class="panel" aria-label="Repositories">
  {#if data.repositories.length === 0}
    <p class="panel-empty">No repositories yet.</p>
  {:else}
    <ul>
      {#each data.repositories as trusted (trusted.id)}
        <li class="repository">
          <div class="facts-of">
            <h2 class="name">{trusted.repository}</h2>
            <p class="muted">
              Branch <span class="mono">{trusted.branch}</span>, <span class="mono">{trusted.workflow}</span>, added by {by(trusted.addedBy, data.viewer)}
            </p>
            <p class="muted">
              {#if trusted.lapsed}
                Expired without a deploy. Add it again to use it.
              {:else if trusted.lastUsedAt === null}
                No deploys yet
              {:else}
                Last deployed <time datetime={trusted.lastUsedAt}>{when(trusted.lastUsedAt)}</time>
              {/if}
            </p>
            <div class="limit"><FactList label="The most its workflows may use" facts={limitFacts(trusted.limit)} /></div>
          </div>
          {#if canChange}
            <form method="POST" action="?/remove" use:enhance={changes.submit}>
              <input type="hidden" name="id" value={trusted.id} />
              <input type="hidden" name="repository" value={trusted.repository} />
              <button class="button button-danger button-compact" disabled={changes.busy} aria-label="Remove {trusted.repository}">Remove</button>
            </form>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

{#if canChange}
  <section class="panel" aria-labelledby="add">
    <div class="panel-head"><h2 class="panel-title" id="add">Add a repository</h2></div>
    <form method="POST" action="?/trust" class="panel-body add" use:enhance={changes.submit}>
      <div class="place">
        <div class="wide">
          <label class="field-label" for="repository">Repository</label>
          <input class="input mono" id="repository" name="repository" required placeholder="owner/name" pattern="[^\s\/]+\/[^\s\/]+" autocomplete="off" autocapitalize="off" spellcheck="false" value={typed.repository} />
        </div>
        <div>
          <label class="field-label" for="branch">Branch</label>
          <input class="input mono" id="branch" name="branch" required autocomplete="off" autocapitalize="off" spellcheck="false" value={typed.branch} />
        </div>
        <div>
          <label class="field-label" for="workflow">Workflow file</label>
          <input class="input mono" id="workflow" name="workflow" required autocomplete="off" autocapitalize="off" spellcheck="false" value={typed.workflow} />
        </div>
      </div>
      <fieldset>
        <legend class="legend">The most its workflows may use</legend>
        <p class="hint" id="most">A deploy that asks for more waits until someone runs it here.</p>
        <div class="kinds">
          {#each KINDS as { name, label } (name)}
            <div>
              <label class="field-label" for="limit-{name}">{label}</label>
              <input class="input mono" id="limit-{name}" {name} autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="most" value={typed[name]} />
            </div>
          {/each}
          <div>
            <label class="choice">
              <input type="checkbox" name="database" checked={typed.database} />
              The bot's database
            </label>
            <label class="choice">
              <input type="checkbox" name="public" checked={typed.public} />
              An HTTP route or Activity, open to anyone
            </label>
          </div>
        </div>
      </fieldset>
      <button class="button button-primary button-compact submit" disabled={changes.busy}>Add repository</button>
    </form>
  </section>
{/if}

<style>
  .panel {
    margin-top: 1.5rem;
  }
  .repository {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    padding: 1rem;
    border-bottom: 1px solid var(--rule);
  }
  .repository:last-child {
    border-bottom: none;
  }
  .facts-of {
    min-width: 0;
  }
  .name {
    color: var(--ink);
    font-weight: 550;
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--muted);
    font-size: 0.875rem;
  }
  .mono {
    font-family: var(--font-code);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }
  .limit {
    margin-top: 0.5rem;
  }
  .add {
    display: grid;
    gap: 1.25rem;
  }
  .place,
  .kinds {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(11rem, 100%), 1fr));
    gap: 0.75rem;
    align-items: end;
  }
  /* Wide enough to read the few names each usually lists. */
  .kinds {
    grid-template-columns: repeat(auto-fit, minmax(min(18rem, 100%), 1fr));
  }
  .add .input {
    width: 100%;
  }
  .legend {
    color: var(--ink);
    font-weight: 550;
  }
  .hint {
    margin-bottom: 0.75rem;
    color: var(--muted);
    font-size: 0.875rem;
  }
  .choice {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.25rem;
  }
  .submit {
    justify-self: start;
  }
  @media (min-width: 48rem) {
    .place {
      grid-template-columns: 2fr 1fr 1fr;
    }
  }
</style>
