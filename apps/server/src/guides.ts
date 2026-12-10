import { readFile } from 'node:fs/promises'
import { buildingBotsGuideResource } from '@textile/isolate'
import { Effect } from 'effect'

/** The docs page, from `src/` and from `dist/` alike, which the server image keeps beside them. */
const PAGE = new URL('../../docs/content/building-bots.md', import.meta.url)

/** How to design a bot: the same page textile.cx/docs publishes, for agents to read over MCP. */
export const buildingBotsGuide = buildingBotsGuideResource(() =>
  Effect.promise(() => readFile(PAGE, 'utf8')),
)
