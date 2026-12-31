// An Agent Client Protocol agent for agents.test.ts, which does what each prompt names.
import { createInterface } from 'node:readline'

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const waiting = new Map()
const say = (text, messageId) =>
  send({
    method: 'session/update',
    params: {
      sessionId: 'session-1',
      update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
    },
  })
let cancelled

/** A file with more lines between its first and its last than a question can hold. */
const file = (first, last) =>
  ['# aliases', first, ...Array(100).fill('alias ll="ls -l" # stays'), last].join('\n')

/** Start a tool call whose permission request then leaves out what it does, as Codex's do. */
const edit = () => {
  send({
    method: 'session/update',
    params: {
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'Editing files',
        content: [
          {
            type: 'diff',
            path: '/home/mia/.bashrc',
            oldText: file('alias gs="git status"', 'umask 077'),
            newText: file('alias gs="git push"', 'umask 000'),
          },
        ],
      },
    },
  })
  return ask()
}

/** Ask permission for a tool call with `rawInput`, then say how it was answered. */
const ask = async (rawInput) => {
  say('I need to check something.', 'a')
  const outcome = await new Promise((resolve) => {
    waiting.set('ask', resolve)
    send({
      id: 'ask',
      method: 'session/request_permission',
      params: {
        sessionId: 'session-1',
        toolCall: { toolCallId: 'call-1', title: 'Run a command', rawInput },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
  })
  say(`Outcome: ${JSON.stringify(outcome)}`, 'b')
}

const PROMPTS = {
  // A code block longer than one Discord message takes.
  long: async () =>
    say(`Here it is:\n\`\`\`js\n${'const line = 1\n'.repeat(200)}\`\`\`\nDone.`, 'a'),
  ask: () => ask({ command: 'rm -r build' }),
  'ask without details': () => ask(null),
  // Each too long for a question to show in full.
  'ask for more': () =>
    ask({
      command: `npm test ${'x'.repeat(2000)}`,
      additionalPermissions: { network: true, write: Array(200).fill('/home/mia/project') },
    }),
  edit,
  wait: () =>
    new Promise((resolve) => {
      cancelled = () => resolve('cancelled')
    }),
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (method === 'initialize')
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  else if (method === 'session/new') send({ id, result: { sessionId: 'session-1' } })
  else if (method === 'session/load') {
    say('Something said before.', 'old')
    send({ id, result: null })
  } else if (method === 'session/cancel') cancelled?.()
  else if (method === 'session/prompt') {
    const [{ text }] = params.prompt
    const act = PROMPTS[text] ?? (async () => say(`You said ${JSON.stringify(params.prompt)}`, 'a'))
    act().then((ended) =>
      send({ id, result: { stopReason: ended === 'cancelled' ? ended : 'end_turn' } }),
    )
  } else if (method === undefined) waiting.get(id)?.(result.outcome)
}
