<script lang="ts">
import DiscordLogo from '#lib/components/DiscordLogo.svelte'
import { COMMUNITY, ORIGIN } from '#lib/site.ts'
import type { PageProps } from './$types'

let { data }: PageProps = $props()

/** Why a link lets nobody in. */
const CLOSED = {
  'used-up': {
    title: 'This invite is used up',
    why: 'Everyone it had room for has joined.',
  },
  ended: {
    title: 'This invite has ended',
    why: 'Its end date has passed.',
  },
  stopped: {
    title: 'This invite no longer works',
    why: 'It was replaced or turned off.',
  },
  unknown: {
    title: "This isn't an invite",
    why: 'Check that you have the whole link.',
  },
}

const TITLE = "You're invited to Textile"
const DESCRIPTION = 'Discord bot hosting for AI agents. Sign in with Discord to join.'
</script>

<!-- What a post or a chat shows of the link. -->
<svelte:head>
  <title>{TITLE}</title>
  <meta name="robots" content="noindex" />
  <meta name="description" content={DESCRIPTION} />
  <meta property="og:title" content={TITLE} />
  <meta property="og:description" content={DESCRIPTION} />
  <meta property="og:image" content="{ORIGIN}/og.png" />
  <meta name="twitter:card" content="summary_large_image" />
</svelte:head>

<!-- A step before signing in, so it keeps the landing page's dark, as /access does. -->
<section class="page" data-scheme="dark">
  {#if data.state === 'refused'}
    <h1 class="page-title">You can't join with an invite</h1>
    <p class="page-lede">This Discord account doesn't have access to Textile.</p>
    <div class="mt-10">
      <a class="button button-primary" href={COMMUNITY.invite}>Join the Discord server</a>
    </div>
  {:else if data.state === 'open' || data.state === 'failed'}
    <h1 class="page-title">{data.state === 'failed' ? "Sign-in didn't finish" : TITLE}</h1>
    <p class="page-lede">
      {data.state === 'failed'
        ? "Discord didn't finish signing you in. Try again in a moment."
        : 'Textile hosts Discord bots for AI agents. Sign in with Discord to join.'}
    </p>
    <div class="mt-10">
      <a class="button button-primary" href={data.login} data-sveltekit-reload><DiscordLogo />Sign in with Discord</a>
    </div>
  {:else}
    <h1 class="page-title">{CLOSED[data.state].title}</h1>
    <p class="page-lede">{CLOSED[data.state].why} You can ask for another, or sign in to join the waitlist.</p>
    <div class="mt-10">
      <a class="button button-primary" href={data.login} data-sveltekit-reload><DiscordLogo />Join the waitlist</a>
    </div>
  {/if}
</section>
