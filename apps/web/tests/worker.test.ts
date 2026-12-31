import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { unstable_startWorker } from 'wrangler'

let worker: Awaited<ReturnType<typeof unstable_startWorker>>

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
    bindings: { SESSION_KEY: { type: 'secret_text', value: Buffer.alloc(32).toString('base64') } },
    dev: { persist: false, server: { port: 0 }, inspector: false, watch: false },
  })
}, 60_000)

afterAll(() => worker?.dispose())

// Proves even a request for an existing static asset on www redirects to the same path and query on the apex.
it('redirects www before serving static assets', async () => {
  const www = await worker.fetch('https://www.textile.cx/og.png?from=test', { redirect: 'manual' })
  expect(www.status).toBe(301)
  expect(www.headers.get('location')).toBe('https://textile.cx/og.png?from=test')

  const apex = await worker.fetch('https://textile.cx/og.png?from=test', { redirect: 'manual' })
  expect(apex.status).toBe(200)
  expect(apex.headers.get('content-type')).toBe('image/png')
})

// Proves no other site, and no sibling host, can show a page of the site inside one of its own.
it.each(['/', '/access', '/docs/connecting', '/no-such-page', '/og.png'])(
  'lets no page frame %s',
  async (path) => {
    const page = await worker.fetch(`https://textile.cx${path}`)
    expect(page.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
  },
)

// Proves a link between docs pages opens without a full reload, and a missing page's data doesn't make the docs reload.
it('serves the page data the docs site fetches when someone follows a link', async () => {
  const data = await worker.fetch('https://textile.cx/docs/connecting/__data.json')
  expect(data.status).toBe(200)
  expect(await data.json()).toMatchObject({ type: 'data' })

  const missing = await worker.fetch('https://textile.cx/docs/no-such-page/__data.json')
  expect(missing.status).toBe(404)
  // The site's version differs from the docs', and a docs page that sees another version reloads.
  expect(missing.headers.get('x-sveltekit-version')).toBeNull()
})
