import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { ROUTE_PREFIX } from '@textile/isolate'

export { handleRoute, NOT_FORWARDED, routeOf, type ServeRoute } from '@textile/isolate'

/**
 * A Node request's URL, built as the MCP adapter's `toWebRequest` builds it: from the client's
 * Host header and raw target, unvalidated. Routing decides on this, so it matches the handler.
 */
const requestUrl = (request: IncomingMessage) =>
  `http://${request.headers.host ?? 'localhost'}${request.url ?? '/'}`

/**
 * The Node request listener for `handler`. Workflow routes skip the MCP adapter, which reads the
 * whole body as text before the handler runs; everything else goes through it.
 */
export const nodeListener = (handler: { fetch: (request: Request) => Promise<Response> }) => {
  const mcp = toNodeHandler(handler)
  return (request: IncomingMessage, response: ServerResponse) => {
    // Decided on the URL the handler will see, so neither dot segments nor a malformed Host can
    // steer a route around the streamed path.
    if (URL.parse(requestUrl(request))?.pathname.startsWith(ROUTE_PREFIX)) {
      return void serveStreamed(handler, request, response)
    }
    void mcp(
      {
        method: request.method ?? 'GET',
        url: request.url ?? '/',
        headers: request.headers,
        [Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
      },
      response,
    )
  }
}

/**
 * Hand a Node request for a workflow route to `handler`. Streamed, a route applies its own size
 * limit and deadline to the upload and keeps its exact bytes. The caller hanging up aborts the
 * request.
 */
const serveStreamed = async (
  handler: { fetch: (request: Request) => Promise<Response> },
  request: IncomingMessage,
  response: ServerResponse,
) => {
  const hangUp = new AbortController()
  const abort = () => hangUp.abort()
  response.on('close', abort)
  // Node 24.9 tells only the connection's current response that the socket closed, not a
  // pipelined one queued behind it.
  request.socket.on('close', abort)
  try {
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers)) {
      for (const item of Array.isArray(value) ? value : [value ?? '']) headers.append(name, item)
    }
    const method = request.method ?? 'GET'
    const answer = await handler.fetch(
      new Request(requestUrl(request), {
        method,
        headers,
        signal: hangUp.signal,
        ...(method === 'GET' || method === 'HEAD'
          ? {}
          : { body: Readable.toWeb(request) as ReadableStream, duplex: 'half' }),
      }),
    )
    const body = Buffer.from(await answer.arrayBuffer())
    // An unread body would otherwise be parsed as the connection's next request.
    if (!request.complete) response.setHeader('connection', 'close')
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(body)
  } catch {
    if (!response.headersSent) response.writeHead(400).end()
  } finally {
    // A kept-alive socket carries later requests, which mustn't each leave a listener on it.
    request.socket.off('close', abort)
  }
}
