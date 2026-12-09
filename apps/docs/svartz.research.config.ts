import { defineConfig } from '@svartz/config'
import { tokens } from './svartz.config'

// The research vault: studies and audits behind Textile's decisions. It has its own config so the published build
// (svartz.config.ts) never sees it; `pnpm research` previews it locally, and nothing builds or deploys it.
export default defineConfig({
  version: '1.0.0',
  vaults: [
    {
      id: 'research',
      path: './research',
      target: { type: 'host' },
      theme: { base: '@svartz/theme-api-docs', tokens },
      site: { title: 'Textile research' },
    },
  ],
})
