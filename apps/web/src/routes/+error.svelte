<script lang="ts">
import { page } from '$app/state'

/** Sign-in failures that another attempt can fix: the auth server refused the code (400) or couldn't be reached (502). */
const RETRYABLE = new Set([400, 502])
</script>

<svelte:head>
  <title>{page.status === 404 ? 'Page not found' : 'Request failed'} · Textile</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<section class="page">
  {#if page.status === 404}
    <h1 class="page-title">Page not found</h1>
    <p class="page-lede">This page doesn't exist. <a href="/">Go to the home page</a> or <a href="/docs/">read the docs</a>.</p>
  {:else}
    <h1 class="page-title">Request failed</h1>
    <p class="page-lede">{page.error?.message}</p>
    <div class="mt-10">
      {#if page.route.id === '/invite/[code]'}
        <!-- The address is the invite, so staying on it keeps it. -->
        <a class="button button-primary" href={page.url.pathname + page.url.search} data-sveltekit-reload>Try again</a>
      {:else if RETRYABLE.has(page.status)}
        <a class="button button-primary" href="/login" data-sveltekit-reload>Sign in again</a>
      {:else}
        <a class="button button-primary" href="/">Go to the home page</a>
      {/if}
    </div>
  {/if}
</section>
