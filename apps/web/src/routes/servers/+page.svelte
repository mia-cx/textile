<script lang="ts">
import ServerIcon from '#lib/components/ServerIcon.svelte'
import type { PageProps } from './$types'

let { data }: PageProps = $props()
</script>

<svelte:head>
  <title>Servers | Textile</title>
</svelte:head>

<main class="console-page" id="content" tabindex="-1">
  <h1 class="console-title">Servers</h1>

  <section class="panel" aria-label="Servers">
    {#if data.listed === null}
      <div class="ask">
        <p>Discord needs your OK before Textile can list your servers.</p>
        <a class="button button-primary button-compact" href="/login?servers" data-sveltekit-reload>Continue with Discord</a>
      </div>
    {:else if data.listed.servers.length === 0}
      <p class="panel-empty">
        {#if data.listed.incomplete}
          Your servers couldn't be checked. Reload in a minute.
        {:else}
          No servers to configure. One shows up here when you have Manage Server in it and a bot on Textile with settings
          is there.
        {/if}
      </p>
    {:else}
      <!-- Each server's page asks Discord as its bots, so passing over a link doesn't load it. -->
      <table class="facts" data-sveltekit-preload-data="tap">
        <thead class="sr-only">
          <tr><th scope="col">Server</th></tr>
        </thead>
        <tbody>
          {#each data.listed.servers as server (server.id)}
            <tr>
              <td>
                <a class="server row-link" href="/servers/{server.id}">
                  <ServerIcon name={server.name} iconUrl={server.iconUrl} />
                  <span class="name"><bdi>{server.name}</bdi></span>
                </a>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>
  {#if data.listed?.incomplete && data.listed.servers.length > 0}
    <p class="incomplete">Some servers may be missing. Reload in a minute.</p>
  {/if}
</main>

<style>
  .panel {
    margin-top: 1.5rem;
  }
  .incomplete {
    margin-top: 1rem;
    color: var(--muted);
  }
  .ask {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 1rem;
    color: var(--ink);
  }
  .server {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-height: 2.75rem;
    color: inherit;
    text-decoration: none;
  }
  .server:hover .name {
    text-decoration: underline;
  }
  .name {
    color: var(--ink);
    font-weight: 550;
    overflow-wrap: anywhere;
  }
</style>
