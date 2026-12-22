import { fileURLToPath } from 'node:url'
import { withSvartzHost } from '@svartz/vite/host'
import adapter from '@sveltejs/adapter-static'
import { sveltekit } from '@sveltejs/kit/vite'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// The Svartz CLI sets SVARTZ_OUT_DIR; the fallback keeps `svelte-kit sync` working on its own.
const outDir = process.env.SVARTZ_OUT_DIR ?? 'build'
// apps/web serves the docs at /docs. Svartz reads the base from here: a `host` target has no basePath.
const BASE = '/docs'

// Svartz's host template: the CLI writes the vault's Tailwind sources and points this alias at them.
export default withSvartzHost(
  defineConfig({
    resolve: {
      alias: {
        'virtual:svartz/tailwind-sources.css':
          process.env.SVARTZ_TAILWIND_SOURCES_PATH ??
          fileURLToPath(new URL('./src/tailwind-sources.css', import.meta.url)),
      },
    },
    plugins: [
      tailwindcss(),
      sveltekit({
        adapter: adapter({ pages: outDir, assets: outDir, fallback: '404.html', strict: true }),
        paths: { base: BASE },
        prerender: {
          // The header and footer link the web app's own pages, outside /docs; apps/web serves those.
          // A generated listing's Markdown twin (`/docs/feed.md`) is converted from the page by apps/web, too.
          handleHttpError: ({ path, message }) => {
            if (path.startsWith(`${BASE}/`) && !/\.md\/?$/.test(path)) throw new Error(message)
          },
        },
      }),
    ],
  }),
)
