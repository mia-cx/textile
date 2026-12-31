#!/usr/bin/env node
// Lets people talk to an agent on this machine through a Discord bot: it starts any harness that
// speaks the Agent Client Protocol, takes the messages a workflow's `agents.connect` hands it over
// a WebSocket to the relay, and answers in Discord as the bot. Nothing connects to this machine.
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { AgentError, startAgent } from './acp.mjs'
import { mcpRequest, RelayError, signedIn } from './relay.mjs'

const USAGE = `Usage: node scripts/agent.mjs <name> [options] -- <command> [arguments]

Connects an agent that speaks the Agent Client Protocol to your Discord bot, as <name>.
For example: node scripts/agent.mjs helper -- gemini --acp

  --bot ID         The bot to connect to, by application ID, if you chose several at sign-in.
  --session ID     Continue this saved session of the agent instead of starting one.
  --full-access    Allow everything the agent asks to do, without asking in Discord.
  --allow USER_ID  Also take messages from this Discord user. Anyone who can message the agent
                   can steer it on this machine, and answer its questions. Repeat it for more.
`
const PROTOCOL = '2025-06-18'
const UPGRADE_REQUIRED = 426
const PING_MS = 30_000
const RETRY_MS = { first: 1000, most: 30_000 }
/** Discord's typing indicator lasts ten seconds. */
const TYPING_MS = 8000
const MESSAGE_LIMIT = 2000
/** How much of what a permission question is about is shown, leaving room for the rest. */
const DETAILS_LIMIT = 1400
/** The most line pairs compared to find what an edit changes: 2,000 lines against 2,000. */
const COMPARED_LIMIT = 4_000_000
const BUTTON_LABEL_LIMIT = 80
const BUTTONS_PER_ROW = 5
const REMEMBERED = 200
const BUTTON = { action: 2, allow: 3, reject: 4, row: 1 }

const stop = (message) => {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

const split = process.argv.indexOf('--')
const own = process.argv.slice(2, split === -1 ? undefined : split)
const [command, ...args] = split === -1 ? [] : process.argv.slice(split + 1)
const { values, positionals } = (() => {
  try {
    return parseArgs({
      args: own,
      allowPositionals: true,
      options: {
        bot: { type: 'string' },
        session: { type: 'string' },
        'full-access': { type: 'boolean' },
        allow: { type: 'string', multiple: true, default: [] },
        help: { type: 'boolean' },
      },
    })
  } catch (error) {
    return stop(`${error.message}\n\n${USAGE}`)
  }
})()
if (values.help) {
  process.stdout.write(USAGE)
  process.exit(0)
}
const [name] = positionals
if (positionals.length !== 1 || command === undefined) stop(USAGE)
if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name))
  stop('The name takes 1 to 32 lowercase letters, digits, and dashes.')
if (values.allow.some((id) => !/^\d{17,20}$/.test(id))) stop('--allow takes a Discord user ID.')
if (values.bot !== undefined && !/^\d{17,20}$/.test(values.bot))
  stop("--bot takes the bot's application ID.")
/** The bot named with --bot, or whichever the saved credentials act as. */
const acting = { botId: values.bot }

const log = (message) => process.stderr.write(`${message}\n`)

/** Discord turned a call down, so it certainly did nothing. */
class RefusedError extends Error {}

/** One Discord call as the bot, through the relay's own tools. */
const discord = async (operationId, path, body) => {
  const [answer] = await mcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'discord_api_write',
        arguments: { operationId, path, ...(body === undefined ? {} : { body }) },
      },
    },
    PROTOCOL,
    acting,
  )
  if (answer?.error || answer?.result?.isError) {
    const reason = answer.error?.message ?? answer.result.content?.[0]?.text ?? 'No reason given.'
    throw /permission|HTTP 4\d\d/i.test(reason) ? new RefusedError(reason) : new Error(reason)
  }
  return answer?.result?.structuredContent?.data
}

/**
 * `text` in pieces Discord takes, broken between lines where it can, with a code block that
 * spans two pieces closed in one and opened again in the next.
 */
const pieces = (text, limit = MESSAGE_LIMIT) => {
  const parts = []
  let rest = text.trim()
  let fence = ''
  while (rest !== '') {
    const head = fence === '' ? '' : `${fence}\n`
    if (head.length + rest.length <= limit) {
      parts.push(head + rest)
      break
    }
    // Room to close the block again.
    const room = limit - head.length - 4
    const line = rest.lastIndexOf('\n', room)
    const cut = line > room / 2 ? line : room
    const piece = rest.slice(0, cut)
    rest = rest.slice(cut).replace(/^\n/, '')
    for (const [opening] of piece.matchAll(/^```.*$/gm)) fence = fence === '' ? opening : ''
    parts.push(head + piece + (fence === '' ? '' : '\n```'))
  }
  return parts
}

/** `text` as a code block's content, which nothing in it can end early. */
const inert = (text) => text.replaceAll('```', '`\u200b`\u200b`')

const isGiven = (value) =>
  value !== undefined &&
  value !== null &&
  value !== '' &&
  (typeof value !== 'object' || Object.keys(value).length > 0)

/** What the harness said of a tool call before, with what `update` adds to it. */
const merged = (before, update) => ({
  ...before,
  ...Object.fromEntries(Object.entries(update).filter(([, value]) => isGiven(value))),
})

/** The lines that stay between two changes: the first and the last, which place the changes. */
const between = (lines) => {
  const shown = lines.length > 2 ? [lines[0], '...', lines.at(-1)] : lines
  return shown.map((line) => `  ${line}`)
}

/** The lines taken out of `before` and put into `after`, in order, with what stays between them. */
const changedLines = (before, after) => {
  if (before.length * after.length > COMPARED_LIMIT)
    return [...before.map((line) => `- ${line}`), ...after.map((line) => `+ ${line}`)]
  // shared[i][j] is the most lines that `before` from i on and `after` from j on have in common.
  const shared = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1))
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      shared[i][j] =
        before[i] === after[j]
          ? shared[i + 1][j + 1] + 1
          : Math.max(shared[i + 1][j], shared[i][j + 1])
  const lines = []
  let i = 0
  let j = 0
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      const from = i
      while (i < before.length && j < after.length && before[i] === after[j]) {
        i++
        j++
      }
      lines.push(...between(before.slice(from, i)))
    } else if (j === after.length || (i < before.length && shared[i + 1][j] >= shared[i][j + 1])) {
      lines.push(`- ${before[i++]}`)
    } else {
      lines.push(`+ ${after[j++]}`)
    }
  }
  return lines
}

/** What a file edit changes. */
const changeOf = ({ path, oldText, newText }) => {
  const before = oldText ? oldText.split('\n') : []
  const after = newText ? newText.split('\n') : []
  while (before.length > 0 && after.length > 0 && before.at(-1) === after.at(-1)) {
    before.pop()
    after.pop()
  }
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  return [path, ...changedLines(before.slice(start), after.slice(start))].join('\n')
}

/**
 * Everything a tool call says it will do, for the person who allows it, in parts: the command, the
 * files, and whatever else the tool was given. Characters that could disguise it, such as those that
 * reorder text, show as `\ufffd`.
 */
const detailsOf = ({ title, rawInput, locations = [], content = [] }) => {
  const command = typeof rawInput?.command === 'string' ? rawInput.command : undefined
  const { command: _, ...rest } = command === undefined ? {} : rawInput
  const input = command === undefined ? rawInput : rest
  // A harness can give an edit both ways; once is enough to read.
  const inInput = (text) => Object.values(rawInput ?? {}).includes(text)
  const files = [
    ...locations.map(({ path }) => path),
    ...content.filter(({ type }) => type === 'diff').map(({ path }) => path),
  ]
  const texts = content.map((part) => part.content?.text).filter((text) => !inInput(text))
  const edits = content.filter(({ type, newText }) => type === 'diff' && !inInput(newText))
  const details = [
    command,
    files.length === 0 ? undefined : `Files:\n${[...new Set(files)].join('\n')}`,
    texts.filter(isGiven).join('\n'),
    isGiven(input) ? JSON.stringify(input, null, 2) : undefined,
    edits.map(changeOf).join('\n'),
  ].filter(isGiven)
  if (details.length === 0) details.push("The agent didn't say what exactly this does.")
  // Some harnesses title a command with the command itself.
  if (!title || !command?.includes(title)) details.unshift(title ?? 'Use a tool')
  return details.map((part) =>
    part.replaceAll('\r\n', '\n').replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '\ufffd'),
  )
}

/**
 * `details` cut to what fits in a question, saying how much is left out. Each part gets an equal
 * share, and what short ones leave goes to longer ones, so none can push another out of sight.
 */
const shortened = (details) => {
  const shown = [...details]
  let room = DETAILS_LIMIT
  let left = details.length
  const shortestFirst = [...details.keys()].sort((a, b) => details[a].length - details[b].length)
  for (const index of shortestFirst) {
    const part = details[index]
    const share = Math.floor(room / left--)
    room -= Math.min(part.length, share)
    if (part.length > share)
      shown[index] =
        `${part.slice(0, share)}\n(${part.length - share} more characters, shown in the terminal)`
  }
  return shown
}

/** The person signed in here, whom the relay names on each connection, since a login can change. */
let owner
/** Whether `userId` may talk to the agent and answer its questions. */
const isAllowed = (userId) =>
  userId !== undefined && (userId === owner || values.allow.includes(userId))
const queue = []
const seen = new Set()
const questions = new Map()
/** The turn being answered: its message, the text not posted yet, and its tool calls by ID. */
let turn

/** Post `text` in the turn's channel, the first piece as a reply to its message. */
const post = async (text) => {
  for (const content of pieces(text)) {
    const first = !turn.answered
    turn.answered = true
    // The agent's text never pings anyone but the person it answers.
    const send = (more) =>
      discord(
        'create_message',
        { channel_id: turn.message.channelId },
        { content, allowed_mentions: { parse: [], replied_user: true }, ...more },
      )
    if (!first) {
      await send()
      continue
    }
    const reply = { message_id: turn.message.id, fail_if_not_exists: false }
    await send({ message_reference: reply }).catch((error) => {
      // A reply needs Read Message History, which a channel can deny the bot; a message doesn't.
      if (!(error instanceof RefusedError)) throw error
      return send()
    })
  }
}

/** Post what the agent has said so far, in order, telling only the terminal when Discord refuses. */
const flush = () => {
  const text = turn.text
  turn.text = ''
  if (text.trim() !== '')
    turn.posting = turn.posting
      .then(() => post(text))
      .catch((error) => log(`Discord didn't take the answer: ${error.message}`))
  return turn.posting
}

const onUpdate = (update) => {
  if (turn === undefined) return
  if (update.toolCallId !== undefined)
    turn.calls.set(update.toolCallId, merged(turn.calls.get(update.toolCallId), update))
  if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
    if (turn.messageId !== undefined && update.messageId !== turn.messageId) flush()
    turn.messageId = update.messageId
    turn.text += update.content.text
  } else if (update.sessionUpdate === 'tool_call') {
    log(`  ${update.title}`)
    flush()
  }
}

/** The option that allows an action, for this time only where the harness offers that. */
const allowing = (options) =>
  options.find(({ kind }) => kind === 'allow_once') ??
  options.find(({ kind }) => kind === 'allow_always')

/**
 * Ask in Discord, with a button per option, and wait for an allowed person's click. With full
 * access, allow it at once instead, unless its turn was stopped.
 */
const onPermission = async ({ toolCall, options }) => {
  const question = randomBytes(8).toString('hex')
  // A harness can leave out what it said of this call before, such as the files of an edit.
  const details = detailsOf(merged(turn?.calls.get(toolCall.toolCallId), toolCall))
  const allowed = values['full-access'] ? allowing(options) : undefined
  log(`  ${allowed ? 'allowed' : 'asks'}: ${details.join('\n\n')}`)
  if (allowed) return turn?.cancelled ? undefined : allowed.optionId
  await flush()
  // Stopped while Discord took what was said before the question, which nobody has seen yet.
  if (turn.cancelled) return undefined
  const buttons = options.map((option, index) => ({
    type: BUTTON.action,
    style: option.kind?.startsWith('reject') ? BUTTON.reject : BUTTON.allow,
    label: option.name.slice(0, BUTTON_LABEL_LIMIT),
    custom_id: `textile-agent:${name}:${question}:${index}`,
  }))
  const rows = []
  for (let from = 0; from < buttons.length; from += BUTTONS_PER_ROW)
    rows.push({ type: BUTTON.row, components: buttons.slice(from, from + BUTTONS_PER_ROW) })
  const asked = `**${name}** asks to do this:\n\`\`\`\n${inert(shortened(details).join('\n\n'))}\n\`\`\``
  const chosen = new Promise((resolve) => questions.set(question, { options, resolve }))
  const channel_id = turn.message.channelId
  let message
  try {
    message = await discord(
      'create_message',
      { channel_id },
      { content: asked, components: rows, allowed_mentions: { parse: [] } },
    )
  } catch (error) {
    log(`Discord didn't take the question, so it's refused: ${error.message}`)
    questions.delete(question)
    return options.find(({ kind }) => kind?.startsWith('reject'))?.optionId
  }
  const answer = await chosen
  questions.delete(question)
  const said =
    answer === undefined ? 'Stopped.' : `**${answer.option.name}**, says ${answer.author.name}.`
  discord(
    'update_message',
    { channel_id, message_id: message.id },
    { content: `${asked}\n${said}`, components: [], allowed_mentions: { parse: [] } },
  ).catch((error) => log(`The question's buttons stayed: ${error.message}`))
  return answer?.option.optionId
}

let agent
const answerNext = async () => {
  if (turn !== undefined || queue.length === 0) return
  const message = queue.shift()
  turn = {
    message,
    text: '',
    calls: new Map(),
    answered: false,
    cancelled: false,
    posting: Promise.resolve(),
  }
  log(`${message.author.name}: ${message.content}`)
  const typing = () => {
    // While a question waits, it's the person's turn.
    if (questions.size === 0)
      discord('trigger_typing_indicator', { channel_id: message.channelId }).catch(() => {})
  }
  typing()
  const indicator = setInterval(typing, TYPING_MS)
  try {
    const reason = await agent.prompt([
      ...(message.content === '' ? [] : [{ type: 'text', text: message.content }]),
      ...message.files.map(({ name: file, url, type }) => ({
        type: 'resource_link',
        name: file,
        uri: url,
        ...(type ? { mimeType: type } : {}),
      })),
    ])
    if (reason === 'cancelled') turn.text += '\n\nStopped.'
    else if (reason !== 'end_turn')
      turn.text += `\n\n(It ended early: ${reason.replaceAll('_', ' ')}.)`
  } catch (error) {
    turn.text += `\n\nThe agent failed: ${error.message}`
  }
  clearInterval(indicator)
  if (!turn.answered && turn.text.trim() === '') turn.text = 'Done.'
  await flush()
  turn = undefined
  answerNext()
}

const cancelTurn = () => {
  turn.cancelled = true
  for (const { resolve } of questions.values()) resolve(undefined)
  agent.cancel()
}

/** Whether the agent takes `event`: only from an allowed person, and a click only while asked. */
const take = (event) => {
  if (!isAllowed(event?.author?.id)) return false
  if (event.kind === 'choice') {
    const asked = questions.get(event.question)
    const option = asked?.options[event.option]
    if (option === undefined) return false
    asked.resolve({ option, author: event.author })
    return true
  }
  if (event.kind !== 'message') return false
  // One message can run its workflow twice.
  if (seen.has(event.id)) return true
  seen.add(event.id)
  if (seen.size > REMEMBERED) seen.delete(seen.values().next().value)
  if (event.content.toLowerCase() === 'stop' && turn !== undefined) {
    cancelTurn()
    return true
  }
  queue.push(event)
  answerNext()
  return true
}

/** Why the relay ends a connection for good, as its broker names it (apps/broker). */
const ENDED = {
  replaced: `Another agent connected as ${name}, so this one stopped.`,
  signedOut:
    'Your login was revoked, or you no longer manage the bot. Run the login helper again to reconnect.',
}

/** Hold a socket to the relay until it closes. */
const connected = async () => {
  let connection
  // A plain request first: it says why the relay refuses, which a WebSocket can't.
  const response = await signedIn((resource, headers) => {
    const url = new URL(`/agents/${name}`, resource)
    if (values.bot !== undefined) url.searchParams.set('bot_id', values.bot)
    connection = { url, headers }
    return fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) })
  }, acting)
  // Several bots were chosen at sign-in, and the relay lists them.
  if (response.status === 400)
    stop(
      `${(await response.json()).error_description}\nStart again with --bot and one of these IDs.`,
    )
  if (response.status !== UPGRADE_REQUIRED)
    throw new Error(
      response.status === 404
        ? 'This relay takes no agents.'
        : `The relay answered HTTP ${response.status}.`,
    )
  const { url, headers } = connection
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, { headers })
  return new Promise((resolve) => {
    let heard = true
    const ping = setInterval(() => {
      // The last ping went unanswered, or the socket is half closed: the connection is gone.
      if (!heard || socket.readyState > WebSocket.OPEN) return end()
      heard = false
      if (socket.readyState === WebSocket.OPEN) socket.send('ping')
    }, PING_MS)
    const end = () => {
      clearInterval(ping)
      socket.close()
      resolve()
    }
    socket.addEventListener('close', end)
    socket.addEventListener('message', ({ data }) => {
      heard = true
      if (data === 'pong') return
      const { id, event, ready, ended } = JSON.parse(data)
      if (ended !== undefined) stop(ENDED[ended] ?? 'The relay ended the connection.')
      else if (ready !== undefined) {
        owner = ready.userId
        log(`Connected as ${name}. Message your bot, or mention it, to talk to the agent.`)
      } else socket.send(JSON.stringify({ id, taken: take(event) }))
    })
  })
}

try {
  agent = await startAgent({
    command,
    args,
    cwd: process.cwd(),
    session: values.session,
    onUpdate,
    onPermission,
  })
} catch (error) {
  stop(error instanceof AgentError ? error.message : String(error))
}
agent.exited.then(stop)
process.once('exit', () => agent.stop())
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0))
log(`The agent's session is ${agent.sessionId}. Continue it later with --session.`)

for (let wait = RETRY_MS.first; ; wait = Math.min(wait * 2, RETRY_MS.most)) {
  const started = Date.now()
  try {
    await connected()
    // A connection that held is no sign of trouble, so the next try comes at once.
    if (Date.now() - started > RETRY_MS.most) wait = RETRY_MS.first / 2
    log('Disconnected. Connecting again.')
  } catch (error) {
    if (error instanceof RelayError) stop(error.message)
    log(`Couldn't connect: ${error.message} Trying again.`)
  }
  await delay(wait)
}
