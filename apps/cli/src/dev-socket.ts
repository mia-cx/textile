// A developed workflow's connection to Textile: its runs arrive on it, and every request their code
// makes goes back over it, to be served there as a published workflow's is.
// apps/broker/src/dev-sockets.ts is the other end.
import { setTimeout as delay } from 'node:timers/promises'
import type { Serve } from './dev-runtime.ts'
import { type ActingAs, RelayError, SignInError, signedIn } from './relay.ts'

const UPGRADE_REQUIRED = 426
const NOT_FOUND = 404
const CONNECT_TIMEOUT_MS = 30_000
const PING_MS = 30_000
const RETRY_MS = { first: 1_000, most: 30_000 }
/** Cloudflare takes WebSocket messages of up to 32 MiB, and base64 makes a body a third larger. */
const BODY_LIMIT_BYTES = 23 * 1024 * 1024
/** Statuses whose responses carry no body. */
const NO_BODY = [204, 205, 304]
/** What describes one hop's copy of a body, which is sent decoded and in base64 here. */
const HOP_HEADERS = [
  'connection',
  'content-encoding',
  'content-length',
  'host',
  'transfer-encoding',
  'x-textile-run',
]

const ENDED: Readonly<Record<string, string>> = {
  replaced: 'someone runs it on another computer now',
  signedOut: 'your login was revoked, or you no longer manage the bot',
}

export interface DevConnectionOptions {
  readonly acting: ActingAs
  readonly workflow: string
  /** Runs the workflow on `input`, the run's input as JSON, and resolves its report. */
  readonly onRun: (input: string, serve: Serve) => Promise<string>
  /** Why the connection ended for good, though nobody closed it. */
  readonly onEnd: (reason: string) => void
  readonly print: (line: string) => void
}

export interface DevConnection {
  readonly close: () => void
}

/** What Textile sends: a run to run, the answer to a request of one, or why it hung up. */
type Received =
  | { readonly run: string; readonly input: string }
  | {
      readonly call: number
      /** Null when the request failed on its way, so the code's `fetch` rejects. */
      readonly status: number | null
      readonly headers: ReadonlyArray<[string, string]>
      readonly body: string
    }
  | { readonly ended: string }

const kept = (headers: Iterable<[string, string]>) =>
  [...headers].filter(([name]) => !HOP_HEADERS.includes(name.toLowerCase()))

/** Open a socket for `workflow`, once Textile let the login in. */
const open = async (acting: ActingAs, workflow: string) => {
  let where: { readonly url: URL; readonly headers: Record<string, string> } | undefined
  // A plain request first: it says why Textile refuses, which a WebSocket can't.
  const response = await signedIn((resource, headers) => {
    const url = new URL(`/agents/dev/${workflow}`, resource)
    if (acting.botId !== undefined) url.searchParams.set('bot_id', acting.botId)
    where = { url, headers }
    return fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    })
  }, acting)
  await response.body?.cancel()
  if (response.status === NOT_FOUND) {
    throw new RelayError("This Textile can't run workflows on your computer.")
  }
  if (response.status !== UPGRADE_REQUIRED || where === undefined) {
    throw new RelayError(`Textile answered HTTP ${response.status}. Try again.`)
  }
  const { url, headers } = where
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, { headers })
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    const failed = () =>
      reject(new RelayError(`Textile didn't open the connection for ${workflow}.`))
    socket.addEventListener('error', failed, { once: true })
    socket.addEventListener('close', failed, { once: true })
  })
  return socket
}

/** Serve `socket` until it closes. Resolves why Textile ended it, or undefined when it just broke. */
const serve = (socket: WebSocket, onRun: DevConnectionOptions['onRun']) =>
  new Promise<string | undefined>((resolve) => {
    const calls = new Map<
      number,
      { readonly answer: (response: Response) => void; readonly fail: (error: Error) => void }
    >()
    let lastCall = 0
    let heard = true
    const send = (message: object) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
    }
    const ping = setInterval(() => {
      // The last ping went unanswered: the connection is gone.
      if (!heard) return end()
      heard = false
      if (socket.readyState === WebSocket.OPEN) socket.send('ping')
    }, PING_MS)
    const end = (ended?: string) => {
      clearInterval(ping)
      socket.close()
      for (const { fail } of calls.values()) fail(new Error('Textile disconnected.'))
      calls.clear()
      resolve(ended)
    }
    /** Has Textile serve a request that run `run` made. */
    const serveFor =
      (run: string): Serve =>
      async (request) => {
        const body = await request.arrayBuffer()
        if (body.byteLength > BODY_LIMIT_BYTES) {
          const message = `Under textile dev, a request takes at most ${BODY_LIMIT_BYTES} bytes.`
          return Response.json({ code: 0, message }, { status: 413 })
        }
        if (socket.readyState !== WebSocket.OPEN) throw new Error('Textile disconnected.')
        lastCall += 1
        const call = lastCall
        const answered = new Promise<Response>((answer, fail) => calls.set(call, { answer, fail }))
        send({
          call,
          run,
          method: request.method,
          url: request.url,
          headers: kept(request.headers),
          body: body.byteLength === 0 ? null : Buffer.from(body).toString('base64'),
        })
        return answered
      }
    socket.addEventListener('close', () => end())
    socket.addEventListener('message', ({ data }) => {
      heard = true
      if (data === 'pong') return
      const received = JSON.parse(String(data)) as Received
      if ('ended' in received) {
        // Now, as the close that follows can take long to arrive.
        end(received.ended)
      } else if ('run' in received) {
        const { run, input } = received
        send({ run, taken: true })
        void onRun(input, serveFor(run)).then((outcome) => send({ run, outcome }))
      } else {
        const { call, status, headers, body } = received
        const waiting = calls.get(call)
        calls.delete(call)
        if (status === null) return waiting?.fail(new Error('The request failed.'))
        waiting?.answer(
          new Response(NO_BODY.includes(status) ? null : Buffer.from(body, 'base64'), {
            status,
            headers: kept(headers),
          }),
        )
      }
    })
  })

/**
 * Connect `workflow`, so its runs come here, and keep it connected until `close`. Rejects when it
 * can't connect the first time.
 */
export const connectDev = async ({
  acting,
  workflow,
  onRun,
  onEnd,
  print,
}: DevConnectionOptions): Promise<DevConnection> => {
  const closing = new AbortController()
  let socket = await open(acting, workflow)
  const keep = async () => {
    for (;;) {
      const ended = await serve(socket, onRun)
      if (closing.signal.aborted) return
      if (ended !== undefined) return onEnd(ENDED[ended] ?? 'Textile ended the connection')
      print(`${workflow} lost its connection. Its last deployed revision runs meanwhile.`)
      for (let ms = RETRY_MS.first; ; ms = Math.min(ms * 2, RETRY_MS.most)) {
        await delay(ms, undefined, { signal: closing.signal })
        const opened = await open(acting, workflow).catch((error: unknown) =>
          error instanceof SignInError ? error : undefined,
        )
        if (opened instanceof SignInError) return onEnd('your login ended')
        if (closing.signal.aborted) return opened?.close()
        if (opened === undefined) continue
        socket = opened
        print(`${workflow} is connected again.`)
        break
      }
    }
  }
  // Rejects only when it's closed while it waits to try again.
  void keep().catch(() => {})
  return {
    close: () => {
      closing.abort()
      socket.close()
    },
  }
}
