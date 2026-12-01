import { renameSync, writeFileSync } from 'node:fs'
import adapter from '@sveltejs/adapter-cloudflare'

const cloudflare = adapter()

/** @type {import('@sveltejs/kit').Config} */
export default {
  kit: {
    adapter: {
      ...cloudflare,
      async adapt(builder) {
        await cloudflare.adapt(builder)
        const entry = `${builder.getBuildDirectory('cloudflare')}/_worker.js`
        renameSync(entry, `${builder.getBuildDirectory('cloudflare-tmp')}/worker.js`)
        // The adapter can serve assets and normalize URLs before running the SvelteKit handle.
        writeFileSync(
          entry,
          `import kit from '../cloudflare-tmp/worker.js';
import { redirectFromWww } from '../../src/lib/server/redirect.ts';
export default {
  fetch(request, env, ctx) {
    return redirectFromWww(new URL(request.url)) ?? kit.fetch(request, env, ctx);
  }
};
`,
        )
      },
    },
  },
}
