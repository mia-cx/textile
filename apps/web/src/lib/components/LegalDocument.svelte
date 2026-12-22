<script lang="ts">
import type { Snippet } from 'svelte'
import { page } from '$app/state'
import Seo from './Seo.svelte'

/**
 * A Textile policy, whose canonical URL is here, on textile.cx. The owner approves its wording.
 */
let {
  path,
  title,
  effective,
  children,
}: {
  path: '/terms' | '/privacy'
  title: string
  /** When this version took effect, as an ISO date. */
  effective: string
  children: Snippet
} = $props()

const effectiveLabel = $derived(
  new Date(`${effective}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }),
)
</script>

<Seo {path} />

<article class="page">
  <h1 class="page-title">Textile {title.toLowerCase()}</h1>
  <p class="mt-5 text-muted">Effective <time datetime={effective}>{effectiveLabel}</time></p>
  <nav aria-label="Textile policies" class="mt-2 flex flex-wrap gap-x-6">
    <a class="policy" href="/terms" aria-current={page.url.pathname === '/terms' ? 'page' : undefined}>Terms of service</a>
    <a class="policy" href="/privacy" aria-current={page.url.pathname === '/privacy' ? 'page' : undefined}>Privacy policy</a>
  </nav>
  <div class="legal mt-6">
    {@render children()}
  </div>
</article>

<style>
  .policy {
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
  }
  .policy[aria-current='page'] {
    color: var(--ink);
    text-decoration: none;
    font-weight: 600;
  }
  .legal :global(h2) {
    margin-top: 2.5rem;
    font-size: 1.5rem;
    font-weight: 750;
  }
  .legal :global(p) {
    margin-top: 1rem;
  }
  .legal :global(ul) {
    margin-top: 1rem;
    padding-left: 1.25rem;
    list-style: disc;
  }
  .legal :global(li + li) {
    margin-top: 0.375rem;
  }
  .legal :global(code) {
    padding: 0.05em 0.3em;
    border-radius: var(--radius-s);
    background: var(--sunken);
    color: var(--ink);
    font-size: 0.9em;
  }
  .legal {
    overflow-wrap: anywhere;
  }
</style>
