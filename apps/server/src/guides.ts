import { readFile } from 'node:fs/promises'
import { defineResource } from '@textile/core'
import { BUILDING_BOTS_GUIDE } from '@textile/isolate'
import { Effect } from 'effect'

/** The docs page, from `src/` and from `dist/` alike, which the server image keeps beside them. */
const PAGE = new URL('../../docs/content/building-bots.md', import.meta.url)

/** How to design a bot: the same page textile.cx/docs publishes, for agents to read over MCP. */
export const buildingBotsGuide = defineResource({
  name: 'building-bots',
  title: 'Building bots',
  description:
    'How to design a workflow bot: per-server settings with defineSettings, one configuration command per feature, serving many servers, where state goes, and limits. Read it before writing a workflow.',
  uri: BUILDING_BOTS_GUIDE.uri,
  mimeType: 'text/markdown',
  read: () => Effect.promise(() => readFile(PAGE, 'utf8')),
})
