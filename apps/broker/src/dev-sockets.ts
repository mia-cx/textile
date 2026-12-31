/**
 * The workflows people develop on their own computers with `textile dev` (apps/cli): each is a
 * WebSocket to the bot's `Bot` object under the workflow's name. A run goes to that computer, and
 * every request its code makes comes back here and is served as a user Worker's is, under the run's
 * grants and deadline. So the computer gets events and answers, never the bot's token. Its code
 * reads secrets from a file there, never the bot's stored ones.
 * apps/docs/research/local-development.md has the design.
 */
import { type Connected, finish } from './agent-sockets.ts'
import type { Run } from './index.ts'

/** Who develops which workflow, kept with the socket while the object hibernates. */
export interface Developing extends Connected {
  readonly botId: string
  readonly workflow: string
}

/** A request the code of run `run` made, which the computer numbers `call`. */
interface Call {
  readonly run: string
  readonly call: number
  readonly method: string
  readonly url: string
  readonly headers: ReadonlyArray<[string, string]>
  /** In base64, or null without one. */
  readonly body: string | null
}

/**
 * What the computer sends: that it has run `run`, as soon as it does; a request the run made; or what
 * it reported in the end.
 */
type Sent =
  | { readonly run: string; readonly taken: true }
  | Call
  | { readonly run: string; readonly outcome: string }

const TAG = 'dev:'
/** A close code for a connection that died. */
const NO_ANSWER = 1011
/** How long finding out whether the person may still use the bot may hold up a run. */
const CHECK_MS = 1_000
/**
 * How long a computer has to say it has a run, the check before it included. One that doesn't is gone
 * without having closed its socket, as a sleeping laptop is. It leaves the user Worker time to answer
 * an interaction.
 */
const TAKE_MS = 1_500
/** How long past its deadline a run is remembered, so its caller times it out first. */
const FORGET_AFTER_MS = 1_000

const refused = (message: string) => Response.json({ code: 0, message }, { status: 403 })

export const devSockets = (
  state: DurableObjectState,
  /** Whether the person may still use the bot, or undefined when that can't be found out now. */
  stands: (developing: Developing) => Promise<boolean | undefined>,
  serve: (request: Request, run: Run) => Promise<Response>,
) => {
  /** The runs under way, by ID, each with the workflow whose computer runs it. */
  const runs = new Map<
    string,
    {
      readonly workflow: string
      readonly run: Run
      /** The computer has it. */
      readonly taken: () => void
      /** The computer reported how it ended. */
      readonly ended: (report: string) => void
      /** The computer went away: the run failed, or never started when it hadn't taken it. */
      readonly lost: () => void
    }
  >()

  /** The open sockets for `workflow`: one, since each new one closes those before it. */
  const open = (workflow: string) =>
    state
      .getWebSockets(`${TAG}${workflow}`)
      .filter(({ readyState }) => readyState === WebSocket.OPEN)

  const answer = async (socket: WorkerWebSocket, workflow: string, sent: Call) => {
    const { call, method, url, headers, body } = sent
    const under = runs.get(sent.run)
    if (under?.workflow === workflow) under.taken()
    try {
      const response =
        under?.workflow === workflow
          ? await serve(
              new Request(url, {
                method,
                headers: [...headers],
                ...(body === null ? {} : { body: Buffer.from(body, 'base64') }),
              }),
              under.run,
            )
          : refused('Refused: the run is over.')
      const bytes = Buffer.from(await response.arrayBuffer())
      socket.send(
        JSON.stringify({
          call,
          status: response.status,
          headers: [...response.headers],
          body: bytes.toString('base64'),
        }),
      )
    } catch {
      // As a user Worker's request that failed on the way: its `fetch` rejects.
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ call, status: null }))
    }
  }

  /** End the runs on `workflow`'s computer, which went away. */
  const abandon = (workflow: string) => {
    for (const under of [...runs.values()]) if (under.workflow === workflow) under.lost()
  }

  return {
    /** Whether `socket` is one of these. */
    owns: (socket: WorkerWebSocket) => state.getTags(socket).some((tag) => tag.startsWith(TAG)),

    /** Open the socket for a workflow, in place of the one it had. */
    accept: (developing: Developing): Response => {
      const { workflow } = developing
      const { 0: client, 1: server } = new WebSocketPair()
      for (const earlier of open(workflow)) finish(earlier, 'replaced')
      abandon(workflow)
      state.acceptWebSocket(server, [`${TAG}${workflow}`])
      server.serializeAttachment(developing)
      return new Response(null, { status: 101, webSocket: client } as ResponseInit)
    },

    /**
     * What `workflow` reported of `run` on its developer's computer, or undefined while nobody
     * develops it, nobody can say whether its developer still may, or the computer doesn't answer: one
     * that wakes later finds the run over, so its code can do nothing with it. Rejects when the
     * computer goes away meanwhile.
     */
    run: async (workflow: string, run: Run, input: string): Promise<string | undefined> => {
      const [socket] = open(workflow)
      if (socket === undefined) return undefined
      const takenBy = Date.now() + TAKE_MS
      const standing = await Promise.race([
        stands(socket.deserializeAttachment() as Developing),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), CHECK_MS)),
      ])
      // The socket stays: the next run asks again.
      if (standing === undefined) return undefined
      if (!standing) {
        finish(socket, 'signedOut')
        return undefined
      }
      const { runId } = run
      return new Promise((resolve, reject) => {
        const end = (report: string | Error | undefined) => {
          clearTimeout(timer)
          clearTimeout(unanswered)
          runs.delete(runId)
          if (report instanceof Error) reject(report)
          else resolve(report)
        }
        let started = false
        const unanswered = setTimeout(() => {
          abandon(workflow)
          socket.close(NO_ANSWER)
        }, takenBy - Date.now())
        const left = (run.deadline ?? Date.now()) - Date.now()
        const timer = setTimeout(
          () => end(new Error('It ran past its deadline.')),
          left + FORGET_AFTER_MS,
        )
        runs.set(runId, {
          workflow,
          run: { ...run, secrets: [] },
          taken: () => {
            started = true
            clearTimeout(unanswered)
          },
          ended: end,
          lost: () =>
            end(started ? new Error('The computer that ran it disconnected.') : undefined),
        })
        try {
          socket.send(JSON.stringify({ run: runId, input }))
        } catch {
          end(undefined)
        }
      })
    },

    /** A message from a developer's computer. */
    message: async (socket: WorkerWebSocket, data: string | ArrayBuffer): Promise<void> => {
      if (typeof data !== 'string') return
      const { workflow } = socket.deserializeAttachment() as Developing
      const sent = JSON.parse(data) as Sent
      if ('call' in sent) return answer(socket, workflow, sent)
      const under = runs.get(sent.run)
      if (under?.workflow !== workflow) return
      if ('taken' in sent) under.taken()
      else under.ended(String(sent.outcome))
    },

    /**
     * A developer's socket closed. Resolves what it was for once nothing took its place, so storage
     * can forget it, or undefined.
     */
    closed: (socket: WorkerWebSocket): Developing | undefined => {
      const developing = socket.deserializeAttachment() as Developing
      if (open(developing.workflow).length > 0) return undefined
      abandon(developing.workflow)
      return developing
    },
  }
}
