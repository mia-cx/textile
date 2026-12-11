<script lang="ts">
import DiscordLogo from '$lib/components/DiscordLogo.svelte'
import Seo from '$lib/components/Seo.svelte'
import { COMMUNITY } from '$lib/site'
import type { PageProps } from './$types'

let { data }: PageProps = $props()
</script>

<Seo path="/access" noindex />

<!-- The step after the landing page's sign-in, so it keeps the landing page's dark. -->
<section class="page" data-scheme="dark">
  {#if data.signedIn}
    <h1 class="page-title">You're in</h1>
    <p class="page-lede">You have access to the Textile alpha. Connect your agent to start.</p>
    <div class="mt-10 flex flex-wrap gap-3">
      <a class="button button-primary" href="/docs/connecting/">Connect an agent</a>
      {#if data.dashboard}
        <a class="button button-secondary" href="/dashboard">Open your dashboard</a>
      {/if}
    </div>
    <form method="POST" action="/logout" class="mt-16 border-t border-rule pt-4">
      <button class="text-action" type="submit">Sign out</button>
    </form>
  {:else if data.waitlist}
    <h1 class="page-title">You're on the waitlist</h1>
    <p class="page-lede">
      You've joined {COMMUNITY.name}. Access opens in rounds, by invitation, and each round is announced
      there.
    </p>
    <div class="mt-10">
      <a class="button button-primary" href={COMMUNITY.server}>Open the Discord server</a>
    </div>
    <p class="mt-16 border-t border-rule pt-4">
      <a class="text-action" href="/login" data-sveltekit-reload>Sign in again</a>
    </p>
  {:else if data.denied}
    <h1 class="page-title">You aren't signed in</h1>
    <p class="page-lede">
      The alpha is invite-only. If you cancelled sign-in, try again. Join {COMMUNITY.name} for updates.
    </p>
    <div class="mt-10">
      <a class="button button-primary" href={COMMUNITY.invite}>Join the Discord server</a>
    </div>
    <p class="mt-16 border-t border-rule pt-4">
      <a class="text-action" href="/login" data-sveltekit-reload>Sign in again</a>
    </p>
  {:else if data.failed}
    <h1 class="page-title">Sign-in didn't finish</h1>
    <p class="page-lede">Discord didn't finish signing you in. Try again in a moment.</p>
    <div class="mt-10">
      <a class="button button-primary" href="/login" data-sveltekit-reload><DiscordLogo />Sign in with Discord</a>
    </div>
  {:else}
    <h1 class="page-title">Sign in to Textile</h1>
    <p class="page-lede">Sign in with Discord to check your alpha access.</p>
    <div class="mt-10">
      <a class="button button-primary" href="/login" data-sveltekit-reload><DiscordLogo />Sign in with Discord</a>
    </div>
  {/if}
</section>

<style>
  .text-action {
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
    color: var(--accent-text);
    text-decoration: underline;
    text-decoration-thickness: 1px;
    text-underline-offset: 0.2em;
    cursor: pointer;
  }
  .text-action:hover {
    text-decoration-thickness: 2px;
  }
</style>
