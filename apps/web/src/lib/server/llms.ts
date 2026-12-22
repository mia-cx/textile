import { markdownPath } from '#lib/markdown-paths.ts'
import { PAGES } from '#lib/site.ts'
import { type DocsPage, docsPages } from './docs'

const SUMMARY =
  'Textile is a Discord MCP server with bot hosting. It runs discord.js workflows while the agent is offline, including slash commands, scheduled messages and webhook handlers. Agents can also run one-off scripts and connect their own speech models to Discord voice. Access is invite-only.'

const entry = ({ path, title, description }: DocsPage, origin: string) =>
  `- [${title}](${origin}${markdownPath(path)}): ${description}`

/** `/llms.txt`, in the llmstxt.org format: every page's Markdown twin, the site's own pages first, then the docs. */
export async function llmsTxt(assets: Env['ASSETS'], url: URL) {
  const docs = await docsPages(assets, url)
  return `# Textile

> ${SUMMARY}

Every page is also Markdown at its URL plus \`.md\` (\`/index.md\` for the home page), or at the page's own URL with
\`Accept: text/markdown\`. [llms-full.txt](${url.origin}/llms-full.txt) holds every page below in one file.

## Site

${PAGES.map((page) => entry(page, url.origin)).join('\n')}

## Docs

${docs.map((page) => entry(page, url.origin)).join('\n')}
`
}

/**
 * `/llms-full.txt`: every page's Markdown twin, one after another, fetched as an agent would. Pages render without the
 * visitor's cookies, so the access page reads as it does to anyone signed out.
 */
export async function llmsFullTxt(assets: Env['ASSETS'], url: URL, fetch: typeof globalThis.fetch) {
  const pages = [...PAGES, ...(await docsPages(assets, url))]
  const twins = await Promise.all(
    pages.map(async ({ path }) => {
      const response = await fetch(markdownPath(path), { credentials: 'omit' })
      // A failed twin would otherwise publish its error page as the page's Markdown.
      if (!response.ok) throw new Error(`${markdownPath(path)} answered ${response.status}`)
      return response.text()
    }),
  )
  return `${twins.map((markdown) => markdown.trim()).join('\n\n---\n\n')}\n`
}
