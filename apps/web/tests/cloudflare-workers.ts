import { readFileSync } from 'node:fs'

/** The Workers runtime's `cloudflare:workers` module, which Node lacks. `vitest.config.ts` puts this in its place. */

export const DOCS = new URL('../../docs/.svartz/vaults/docs/dist/', import.meta.url)

const HTML = 'text/html; charset=utf-8'
const TYPES: Record<string, string> = {
  html: HTML,
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain',
}

/**
 * Cloudflare's static assets, as the Worker's binding serves the docs build: a folder answers with its `index.html`,
 * with or without its slash (the binding follows its own redirect), and `/404` is `404.html`.
 */
const ASSETS = {
  async fetch(input: Request | URL | string) {
    const url = new URL(input instanceof Request ? input.url : input)
    const relative = `.${url.pathname.slice('/docs'.length)}`
    const file = new URL(relative, DOCS)
    // Read directly: a prior existence or type check can race with a file changing.
    for (const candidate of [
      file,
      new URL('index.html', `${file.href.replace(/\/$/, '')}/`),
      new URL(`${relative}.html`, DOCS),
    ]) {
      try {
        return new Response(readFileSync(candidate), {
          headers: {
            'content-type':
              TYPES[candidate.pathname.split('.').pop() ?? ''] ?? 'application/octet-stream',
          },
        })
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error
      }
    }
    return new Response('Not found', { status: 404 })
  },
}

/** The Worker's bindings. A test may add the `AUTH` service binding, as production has. */
export const env: Env = { ASSETS }
