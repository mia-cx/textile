/**
 * The agents people keep connected to a bot: each holds a WebSocket to the bot's `Bot` object
 * under a name, and a workflow reaches it there with `agents.connect` from the `textile` module.
 * Central checks the person's login and the bot's token before it opens one (apps/auth).
 *
 * Messages only pass through: nothing is stored, so one for an agent that isn't connected is
 * answered `offline`. The sockets hibernate, so an idle agent keeps no object awake.
 */
import type { AgentDelivery } from '@textile/isolate/cloud'

/** Whose agent a socket carries, kept with the socket while the object hibernates. */
export interface Connected {
  readonly userId: string
  /** The login's client grant, which its owner can revoke while the socket is open. */
  readonly grantId?: string
  /** It connected without the bot's token, so its person must still manage the bot. */
  readonly byGrant?: boolean
}

/** A close code for a socket this object is done with, and one for a connection that died. */
const NORMAL = 1000
const NO_ANSWER = 1011
/** Why a connection ends for good. The agent script (scripts/agent.mjs) and `textile dev` say it. */
type Ended = 'replaced' | 'signedOut'
/**
 * How long an agent has to confirm a message. One that doesn't is gone without having closed its
 * socket, as a sleeping laptop is, and can still get the message when it wakes. It leaves an
 * interaction's run time to answer.
 */
const CONFIRM_MS = 5000
const TAG = 'agent:'

/** Close `socket` for good, saying why first, since a close code can reach its other end late. */
export const finish = (socket: WebSocket, ended: Ended) => {
  socket.send(JSON.stringify({ ended }))
  socket.close(NORMAL)
}

/** `state` holds one bot's sockets; `stands` says whether a socket's access still does. */
export const agentSockets = (
  state: DurableObjectState,
  stands: (connected: Connected) => Promise<boolean>,
) => {
  const waiting = new Map<string, (delivery: AgentDelivery) => void>()

  /** Agent `name`'s open sockets: one, since each new one closes those before it. */
  const open = (name: string) =>
    state.getWebSockets(`${TAG}${name}`).filter(({ readyState }) => readyState === WebSocket.OPEN)

  return {
    /** Open the socket of agent `name`, in place of the one it had. */
    accept: (name: string, connected: Connected): Response => {
      const { 0: client, 1: server } = new WebSocketPair()
      for (const earlier of open(name)) finish(earlier, 'replaced')
      state.acceptWebSocket(server, [`${TAG}${name}`])
      server.serializeAttachment(connected)
      // Tells the agent script whose messages to take: its own person's.
      server.send(JSON.stringify({ ready: { userId: connected.userId } }))
      return new Response(null, { status: 101, webSocket: client } as ResponseInit)
    },

    /** Hand `event` to agent `name`, and say what became of it. */
    deliver: async (name: string, event: unknown): Promise<AgentDelivery> => {
      const [socket] = open(name)
      if (socket === undefined) return 'offline'
      if (!(await stands(socket.deserializeAttachment() as Connected))) {
        finish(socket, 'signedOut')
        return 'offline'
      }
      const id = crypto.randomUUID()
      return new Promise((resolve) => {
        const settle = (delivery: AgentDelivery) => {
          clearTimeout(timer)
          waiting.delete(id)
          resolve(delivery)
        }
        const timer = setTimeout(() => {
          settle('unconfirmed')
          socket.close(NO_ANSWER)
        }, CONFIRM_MS)
        waiting.set(id, settle)
        try {
          socket.send(JSON.stringify({ id, event }))
        } catch {
          settle('offline')
        }
      })
    },

    /** An agent's `{ id, taken }`, which confirms the message sent to it as `id`. */
    confirmed: (data: string | ArrayBuffer) => {
      if (typeof data !== 'string') return
      let answer: { id?: unknown; taken?: unknown } | null
      try {
        answer = JSON.parse(data)
      } catch {
        return
      }
      if (typeof answer?.id !== 'string') return
      waiting.get(answer.id)?.(answer.taken === true ? 'taken' : 'refused')
    },
  }
}
