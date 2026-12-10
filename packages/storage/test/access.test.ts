import { createServer, type IncomingHttpHeaders } from 'node:http'
import { connectStorage } from '@textile/storage'
import { afterEach, expect, it, vi } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

it('sends the Access service token with every request, the opt-out listener included', async () => {
  // Stands in for the storage Worker behind Cloudflare Access, recording what each request carries.
  const seen: Array<{ readonly path: string; readonly headers: IncomingHttpHeaders }> = []
  const server = createServer((request, response) => {
    seen.push({ path: request.url ?? '', headers: request.headers })
    response.writeHead(request.url === '/' ? 204 : 200).end(request.url === '/' ? '' : '{}')
  })
  server.on('upgrade', (request, socket) => {
    seen.push({ path: request.url ?? '', headers: request.headers })
    socket.destroy()
  })
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  cleanup.push(() => new Promise((closed) => server.close(closed)))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server has no port')

  const storage = await connectStorage({
    url: `http://127.0.0.1:${address.port}`,
    secret: 'storage-secret',
    access: { clientId: 'access-id.access', clientSecret: 'access-secret' },
  })
  await storage.loadBot('345678901234567890')
  const lost: string[] = []
  cleanup.push(
    await storage.watch({
      optOutChanged: () => {},
      botChanged: () => {},
      live: () => {},
      lost: (error) => lost.push(error.message),
    }),
  )
  await vi.waitFor(() => expect(lost).not.toHaveLength(0))

  expect(seen.map(({ path }) => path)).toEqual(['/', '/rpc', '/feed'])
  for (const { headers } of seen)
    expect(headers).toMatchObject({
      authorization: 'Bearer storage-secret',
      'cf-access-client-id': 'access-id.access',
      'cf-access-client-secret': 'access-secret',
    })
})
