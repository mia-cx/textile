<script lang="ts">
import FeaturePanel from '#lib/components/FeaturePanel.svelte'
import ServerIcon from '#lib/components/ServerIcon.svelte'
import type { OptionGroup } from '#lib/settings.ts'
import type { PageProps } from './$types'

let { data, form }: PageProps = $props()

/** The server's roles, highest first. One the person couldn't give out themselves is there, but not to choose. */
const roles = $derived<ReadonlyArray<OptionGroup>>([
  {
    label: null,
    options: data.roles.map(({ id, name, choosable }) => ({ id, name, disabled: !choosable })),
  },
])

/** The channels the person can see, by category. A category is one too, so it says which it is. */
const channels = $derived(
  data.channels.map(
    ({ category, channels }): OptionGroup => ({
      label: category,
      options: channels.map(({ id, name }, at) => ({
        id,
        name: category !== null && at === 0 ? `${name} (category)` : `#${name}`,
        disabled: false,
      })),
    }),
  ),
)
</script>

<svelte:head>
  <title>{data.server.name} | Servers | Textile</title>
</svelte:head>

<main class="console-page" id="content" tabindex="-1">
  <a class="back-link" href="/servers">Servers</a>
  <div class="heading">
    <ServerIcon name={data.server.name} iconUrl={data.server.iconUrl} />
    <h1 class="console-title"><bdi>{data.server.name}</bdi></h1>
  </div>

  <!-- Keyed by server too, since a panel keeps what it showed. -->
  {#each data.bots as bot (`${data.server.id}/${bot.id}`)}
    <section class="bot" aria-labelledby="bot-{bot.id}">
      <h2 class="name" id="bot-{bot.id}">
        <img class="avatar" src={bot.avatarUrl} alt="" width="24" height="24" />
        {bot.name ?? bot.id}
      </h2>
      {#each bot.features as feature (`${feature.workflow}/${feature.name}`)}
        {@const id = `${bot.id}/${feature.workflow}/${feature.name}`}
        <FeaturePanel
          {id}
          {feature}
          server={data.server.name}
          {roles}
          {channels}
          result={form?.feature === id ? form : undefined}
        />
      {/each}
    </section>
  {/each}
  {#if data.incomplete}
    <p class="incomplete">Some bots may be missing. Reload in a minute.</p>
  {/if}
</main>

<style>
  .heading {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .bot {
    margin-top: 2rem;
  }
  .incomplete {
    margin-top: 2rem;
    color: var(--muted);
  }
  .name {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    font-size: 1.125rem;
    letter-spacing: -0.02em;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .avatar {
    flex: none;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 50%;
    background: var(--sunken);
  }
</style>
