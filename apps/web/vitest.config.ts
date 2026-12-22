import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// The tests drive the built Worker's SvelteKit server (`pnpm site:build` at the root first, which builds the docs the
// site copies; `pnpm site:check` there builds and tests),
// so they cover the hooks, routes, and pages as deployed.
export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': fileURLToPath(
        new URL('./tests/cloudflare-workers.ts', import.meta.url),
      ),
    },
  },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
})
