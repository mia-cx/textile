import { defineConfig } from 'vitest/config'

// The tests drive the built Worker's SvelteKit server (`pnpm site:build` at the root first, which builds the docs the
// site copies; `pnpm site:check` there builds and tests),
// so they cover the hooks, routes, and pages as deployed.
export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
})
