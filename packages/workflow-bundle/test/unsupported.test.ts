import * as esbuild from 'esbuild'
import { describe, expect, it } from 'vitest'
import {
  unsupportedUses as find,
  unexportedHandlers as findHandlers,
  hardCodedIds as findIds,
} from '../src/unsupported.ts'

const unsupportedUses = (source: string) => find(source, esbuild)
const hardCodedIds = (source: string) => findIds(source, esbuild)
const unexportedHandlers = (source: string) => findHandlers(source, esbuild)

describe("finding schedule() handlers that aren't top-level exports", () => {
  const IMPORT = "import { schedule } from 'textile'\n"
  it.each([
    ['an exported function', `${IMPORT}export async function lift() {}\nschedule('1h', lift)`, []],
    ['an exported const', `${IMPORT}export const lift = () => {}\nschedule('1h', lift)`, []],
    [
      'an export by another name',
      `${IMPORT}const a = () => {}\nexport { a as lift }\nschedule('1h', a)`,
      [],
    ],
    ['a default export', `${IMPORT}export default function lift() {}\nschedule('1h', lift)`, []],
    [
      'a function exported as the default by name',
      `${IMPORT}function lift() {}\nexport default lift\nschedule('1h', lift)`,
      [],
    ],
    [
      'a closure, with schedule required',
      "const { schedule } = require('textile')\nschedule('1h', () => unban(id))",
      ['() => unban(id)'],
    ],
    [
      'a function it keeps to itself, with schedule required by another name',
      "const { schedule: later } = require('textile')\nfunction lift() {}\nlater('1h', lift)",
      ['lift'],
    ],
    [
      'a closure, scheduled straight from require',
      "require('textile').schedule('1h', (x) => x)",
      ['(x) => x'],
    ],
    [
      'a CommonJS export',
      "const { schedule } = require('textile')\nfunction lift() {}\nexports.lift = lift\nschedule('1h', lift)",
      [],
    ],
    [
      'a CommonJS export in an object',
      "const { schedule } = require('textile')\nfunction lift() {}\nmodule.exports = { lift }\nschedule('1h', lift)",
      [],
    ],
    [
      'a CommonJS export passed as itself',
      "const { schedule } = require('textile')\nexports.lift = () => {}\nschedule('1h', exports.lift)",
      [],
    ],
    [
      'a function it keeps to itself',
      `${IMPORT}function lift() {}\nschedule('1h', lift)`,
      ['lift'],
    ],
    ['a closure', `${IMPORT}schedule('1h', () => unban(id))`, ['() => unban(id)']],
    [
      'a renamed import',
      "import { schedule as later } from 'textile'\nfunction lift() {}\nlater('1h', lift)",
      ['lift'],
    ],
    [
      'the module as a namespace',
      "import * as textile from 'textile'\nfunction lift() {}\ntextile.schedule('1h', lift)",
      ['lift'],
    ],
    [
      'a closure, with schedule taken from the required module',
      "const schedule = require('textile').schedule\nschedule('1h', () => 1)",
      ['() => 1'],
    ],
    // A function's own `schedule` is not Textile's, wherever Textile's is bound.
    [
      "a sibling's closure, given to its own schedule parameter",
      `exports.remind = () => 'reminder'
       exports.register = () => {
         const { schedule } = require('textile')
         return schedule('1h', exports.remind)
       }
       exports.queue = (schedule) => schedule('local task', () => 'ran locally')`,
      [],
    ],
    [
      "a closure given to a local schedule that shadows Textile's in the same function",
      `exports.lift = () => {}
       exports.run = () => {
         const { schedule } = require('textile')
         schedule('1h', exports.lift)
         {
           const schedule = (when, task) => task()
           schedule('now', () => 1)
         }
       }`,
      [],
    ],
    [
      'a closure given to a parameter named schedule, beside the import',
      `${IMPORT}export function lift() {}\nschedule('1h', lift)\nfunction queue(schedule) { schedule('now', () => 1) }`,
      [],
    ],
    // What isn't certainly Textile's `schedule`, or certainly not an export, is left to
    // `schedule()` itself, which refuses a handler that isn't an export as it is called.
    [
      'a closure given to a reassigned alias of schedule',
      `${IMPORT}export function remind() { return 'reminder' }
       export function run(defer) {
         let enqueue = schedule
         if (!defer) {
           enqueue = (_when, task) => task()
           return enqueue(0, () => 'ran locally')
         }
         return enqueue('1h', remind)
       }`,
      [],
    ],
    [
      'a closure given to a let alias of schedule',
      `${IMPORT}let later = schedule\nlater('1h', () => 1)`,
      [],
    ],
    [
      'a closure, with the module required whole',
      "const textile = require('textile')\ntextile.schedule('1h', () => 1)",
      [],
    ],
    ['a method', `${IMPORT}schedule('1h', handlers.lift)`, []],
    [
      'a function named somewhere besides the call',
      `${IMPORT}function lift() {}\nconst handlers = { lift }\nschedule('1h', lift)`,
      [],
    ],
    // Another module's `schedule`, such as a cron library's, is none of Textile's business.
    ['a schedule from elsewhere', "import { schedule } from 'cron'\nschedule('1h', () => {})", []],
    ['source that does not compile', `${IMPORT}schedule('1h', (`, []],
  ])('%s', async (_, source, handlers) => {
    expect(await unexportedHandlers(source)).toEqual(handlers)
  })
})

const ROLE = '523456789012345678'
const CHANNEL = '12345678901234567890'

describe('finding Discord IDs written into a workflow', () => {
  it.each([
    ['a role in a string', `member.roles.add('${ROLE}')`, [ROLE]],
    ['a channel in a route', `rest.post(\`/channels/${CHANNEL}/messages\`, {})`, [CHANNEL]],
    ['a mention in text', `m.reply('Ask <@&${ROLE}> in <#${CHANNEL}>')`, [ROLE, CHANNEL]],
    ['a bigint', `const role = ${ROLE}n`, [ROLE]],
    // Rounded on compiling, as it is at runtime: a number can't hold an ID exactly.
    ['a number', `const role = ${ROLE}`, [expect.stringMatching(/^5234567890123456\d\d$/)]],
    ['a repeated ID once', `const a = '${ROLE}', b = "${ROLE}"`, [ROLE]],
    ['an ID in a TypeScript type', `const id: string = '${ROLE}' as const`, [ROLE]],
    // Ordinary code: settings, short numbers, timestamps, and IDs only in comments.
    ['an ID read from settings', 'const { role } = await autorole.get(member.guild.id)', []],
    ['a millisecond timestamp', 'if (Date.now() - 1767225600000 > 86400000) return', []],
    ['an ID in a comment', `// was ${ROLE}\n/* ${CHANNEL} */ m.reply('pong')`, []],
    ['a longer run of digits', `const big = '${'9'.repeat(21)}'`, []],
    ['source that does not compile', `m.reply('${ROLE}'`, []],
  ])('%s', async (_, source, ids) => {
    expect(await hardCodedIds(source)).toEqual(ids)
  })
})

const COLLECTOR = expect.stringContaining('collectors and awaitMessages')

describe('finding what a fresh isolate per event cannot run', () => {
  const CLIENT = "import { Client, Events } from 'discord.js'\nconst client = new Client({})\n"
  /** A workflow that runs `body` on each message `m`. */
  const onMessage = (body: string) =>
    `${CLIENT}client.on('messageCreate', async (m) => { ${body} })`

  it.each([
    ['awaitMessages', onMessage('await m.channel.awaitMessages({ max: 1 })'), [COLLECTOR]],
    [
      'a collector on a reply, by way of a const',
      onMessage("const sent = await m.reply('?'); sent.createMessageComponentCollector()"),
      [COLLECTOR],
    ],
    [
      'a modal awaited in a chained listener named by Events',
      `const { Client, Events } = require('discord.js')
       const client = new Client({})
       client.once('clientReady', () => {}).on(Events.InteractionCreate, async (i) => {
         await i.awaitModalSubmit({ time: 1 }).catch(() => {})
       })`,
      [COLLECTOR],
    ],
    [
      'a collector on a destructured channel',
      `${CLIENT}client.on(Events.MessageCreate, ({ channel }) => channel?.awaitMessages())`,
      [COLLECTOR],
    ],
    [
      'a collector on a fetched channel, in a schedule',
      `${CLIENT}export const poll = async () => {
         const channel = await client.channels.fetch('1')
         await channel.awaitMessages()
       }`,
      [COLLECTOR],
    ],
    // A name alone proves nothing: these are the workflow's own.
    [
      'its own awaitMessages in a fetch handler',
      'const archive = open()\nexport default { fetch: () => archive.awaitMessages() }',
      [],
    ],
    [
      'its own object set on the client',
      `${CLIENT}client.archive = open()\nclient.archive.awaitMessages()`,
      [],
    ],
    [
      'its own object, named like a listener parameter',
      `${onMessage('m.reply("hi")')}\nfunction read(m) { return m.awaitMessages() }`,
      [],
    ],
    [
      'its own object in place of a parameter',
      `${CLIENT}client.on('messageCreate', (m) => { m = open(m); m.awaitMessages() })`,
      [],
    ],
    ['its own event', `${CLIENT}client.on('archived', (archive) => archive.awaitMessages())`, []],
    [
      'its own collector class',
      'class MessageCollector {}\nnew MessageCollector()\nnew lib.InteractionCollector()',
      [],
    ],
    ['files in a response', "Response.json({ files: ['https://example.com/cat.png'] })", []],
    [
      'a collector imported under another name',
      "import { MessageCollector as C } from 'discord.js'; new C(m.channel)",
      [COLLECTOR],
    ],
    [
      'a collector through a namespace',
      "import * as Discord from 'discord.js'; new Discord.InteractionCollector(client)",
      [COLLECTOR],
    ],
    [
      'a collector beside a decorator, which esbuild accepts and acorn alone would not',
      `const log = (c: unknown) => c\n@log class Bot {}\n${onMessage('m.channel.createMessageCollector()')}`,
      [COLLECTOR],
    ],
    [
      'a destructured collector class',
      "const { MessageCollector } = require('discord.js'); new MessageCollector(m.channel)",
      [COLLECTOR],
    ],
    [
      'a collector class destructured under another name',
      "const { MessageCollector: C } = require('discord.js'); new C(m.channel)",
      [COLLECTOR],
    ],
    [
      'a collector after a top-level return, which CommonJS allows',
      "const { Client } = require('discord.js')\nif (!Client) return\nnew Client({}).on('messageCreate', (m) => m.awaitReactions())",
      [COLLECTOR],
    ],
    [
      'a computed collector method',
      onMessage("m.channel['createMessageCollector']()"),
      [COLLECTOR],
    ],
    // Fetched at runtime under the workflow's host grants.
    ['a URL attachment', "m.reply({ files: ['https://example.com/cat.png'] })", []],
    // Text that only mentions them creates nothing.
    ['a message that mentions awaitMessages', "m.reply('Example: .awaitMessages()')", []],
    ['a data key named awaitMessages', 'm.reply(JSON.stringify({ awaitMessages: false }))', []],
    ['a URL sent as text', "m.reply({ content: 'https://example.com/cat.png' })", []],
    ['a local file', "m.reply({ files: ['./cat.png'] })", []],
    ['source that does not compile', 'm.reply(', []],
    // Bundling, not this check, decides whether such source publishes.
    [
      'source nested past the parser’s stack',
      `m.reply(${'['.repeat(5_000)}${']'.repeat(5_000)})`,
      [],
    ],
  ])('%s', async (_, source, issues) => {
    expect(await unsupportedUses(source)).toEqual(issues)
  })

  it.each([
    // Unclosed `files: [` fragments made an earlier pattern rescan the rest of the source each time.
    ['unclosed fragments', `const s = "${'files: ['.repeat(28_000)}"`],
    // Following each name to its origin must neither loop nor rescan the whole chain.
    [
      'long chains of names',
      `const a0 = a1.channel\n${Array.from({ length: 5_000 }, (_, i) => `const a${i + 1} = a${i}.channel\na${i}.awaitMessages()`).join('\n')}`,
    ],
  ])('reads hostile input, %s, in linear time', async (_, source) => {
    const started = performance.now()

    expect(await unsupportedUses(source)).toEqual([])
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})
