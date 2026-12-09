import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { unstable_startWorker } from 'wrangler'

// Proves even a request for an existing static asset on www redirects to the same path and query on the apex.
it('redirects www before serving static assets', async () => {
  const worker = await unstable_startWorker({
    config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
    bindings: { SESSION_KEY: { type: 'secret_text', value: Buffer.alloc(32).toString('base64') } },
    dev: { persist: false, server: { port: 0 }, inspector: false, watch: false },
  })
  try {
    const www = await worker.fetch('https://www.textile.cx/og.png?from=test', {
      redirect: 'manual',
    })
    expect(www.status).toBe(301)
    expect(www.headers.get('location')).toBe('https://textile.cx/og.png?from=test')

    const apex = await worker.fetch('https://textile.cx/og.png?from=test', { redirect: 'manual' })
    expect(apex.status).toBe(200)
    expect(apex.headers.get('content-type')).toBe('image/png')
  } finally {
    await worker.dispose()
  }
}, 60_000)
