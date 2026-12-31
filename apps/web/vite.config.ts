import { renameSync, writeFileSync } from 'node:fs'
import adapter from '@sveltejs/adapter-cloudflare'
import { sveltekit } from '@sveltejs/kit/vite'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

const cloudflare = adapter()

export default defineConfig({
  // Pre-bundled, SvelteKit's server modules load twice in `vite dev`, and the two copies don't share the current request.
  ssr: { optimizeDeps: { exclude: ['@sveltejs/kit'] } },
  plugins: [
    tailwindcss(),
    sveltekit({
      adapter: {
        ...cloudflare,
        async adapt(builder) {
          await cloudflare.adapt(builder)
          const entry = `${builder.getBuildDirectory('cloudflare')}/_worker.js`
          renameSync(entry, `${builder.getBuildDirectory('cloudflare-tmp')}/worker.js`)
          // The adapter serves assets and SvelteKit answers data requests before the site's hooks and routes run.
          writeFileSync(
            entry,
            `import kit from '../cloudflare-tmp/worker.js';
import { docsPageData } from '../../src/lib/server/docs.ts';
import { unframed } from '../../src/lib/server/framing.ts';
import { redirectFromWww } from '../../src/lib/server/redirect.ts';
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    return redirectFromWww(url) ?? unframed(await (docsPageData(env.ASSETS, url) ?? kit.fetch(request, env, ctx)));
  }
};
`,
          )
        },
      },
    }),
  ],
})
