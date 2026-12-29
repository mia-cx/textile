// An Agent Client Protocol client for one session of any harness that speaks it, started as a
// subprocess: https://agentclientprotocol.com. The harness keeps its own tools, files, and settings.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const PROTOCOL_VERSION = 1
const METHOD_NOT_FOUND = -32601
const AUTH_REQUIRED = -32000

/** An error whose message is for the person running the script. */
export class AgentError extends Error {}

/**
 * `part` as one argument on a Windows command line, where a quote needs a backslash, and the
 * backslashes just before a quote need doubling.
 */
const quoted = (part) =>
  `"${part.replace(/(\\*)"/g, String.raw`$1$1\"`).replace(/(\\+)$/, '$1$1')}"`

/**
 * Start `command` and open a session in `cwd`, or continue the saved `session`. `onUpdate` gets each
 * `session/update`, and `onPermission` resolves the ID of the option chosen for a permission request,
 * or undefined when its turn was cancelled first. `exited` resolves once the harness is gone.
 */
export const startAgent = async ({ command, args, cwd, session, onUpdate, onPermission }) => {
  // Windows runs npx and other script launchers only through its shell, which gets one quoted line.
  const windows = process.platform === 'win32'
  const child = spawn(
    windows ? [command, ...args].map(quoted).join(' ') : command,
    windows ? [] : args,
    { cwd, stdio: ['pipe', 'pipe', 'inherit'], shell: windows },
  )
  const waiting = new Map()
  let nextId = 0
  let loading = true

  const exited = new Promise((resolve) => {
    child.once('error', (error) => resolve(`${command} could not start: ${error.message}`))
    child.once('exit', (code, signal) => resolve(`${command} ended (${signal ?? `code ${code}`}).`))
  })
  exited.then((reason) => {
    for (const { reject } of waiting.values()) reject(new AgentError(reason))
    waiting.clear()
  })
  // A harness that ended can't take the write; `exited` says why.
  child.stdin.on('error', () => {})

  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      waiting.set(id, { resolve, reject })
      send({ id, method, params })
    })

  /** The harness asks for something: only permissions, since it isn't offered files or terminals. */
  const answer = async ({ id, method, params }) => {
    if (method !== 'session/request_permission') {
      send({ id, error: { code: METHOD_NOT_FOUND, message: `${method} is not supported.` } })
      return
    }
    const optionId = await onPermission(params)
    send({
      id,
      result: {
        outcome:
          optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId },
      },
    })
  }

  createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on(
    'line',
    (line) => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return // Some harnesses print a banner first.
      }
      if (message === null || typeof message !== 'object') return
      if (message.method === undefined) {
        const reply = waiting.get(message.id)
        waiting.delete(message.id)
        if (message.error)
          reply?.reject(Object.assign(new AgentError(message.error.message), message.error))
        else reply?.resolve(message.result)
      } else if (message.id !== undefined) {
        answer(message)
      } else if (message.method === 'session/update' && !loading) {
        // While a saved session loads, its updates replay what was already said.
        onUpdate(message.params.update)
      }
    },
  )

  const open = async () => {
    const { protocolVersion, agentCapabilities = {} } = await request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'textile', title: 'Textile', version: '0.1.0' },
    })
    if (protocolVersion !== PROTOCOL_VERSION)
      throw new AgentError(
        `${command} speaks ACP version ${protocolVersion}, not ${PROTOCOL_VERSION}.`,
      )
    if (session === undefined)
      return (await request('session/new', { cwd, mcpServers: [] })).sessionId
    const saved = { sessionId: session, cwd, mcpServers: [] }
    if (agentCapabilities.sessionCapabilities?.resume) await request('session/resume', saved)
    else if (agentCapabilities.loadSession) await request('session/load', saved)
    else throw new AgentError(`${command} can't continue a saved session. Leave out --session.`)
    return session
  }

  let sessionId
  try {
    sessionId = await open()
  } catch (error) {
    child.kill()
    throw error.code === AUTH_REQUIRED
      ? new AgentError(`${command} needs you to sign in first. Start it by itself and sign in.`)
      : error
  }
  loading = false

  return {
    sessionId,
    exited,
    /** Give the session `prompt`, content blocks, and wait for its turn to end, with why it did. */
    prompt: async (prompt) => (await request('session/prompt', { sessionId, prompt })).stopReason,
    /** End the current turn, which then ends as `cancelled`. */
    cancel: () => send({ method: 'session/cancel', params: { sessionId } }),
    /** End the harness, by its input too, for one started through a launcher or a shell. */
    stop: () => {
      child.stdin.end()
      child.kill()
    },
  }
}
