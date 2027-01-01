/**
 * `pnpm cli:verify`: prove that the packed CLI works outside this repository.
 *
 * Packs `@mia-cx/textile`, checks the tarball's contents and manifest, and installs it with npm as
 * `npm install -g` does, in an empty folder. There it starts a project with the installed `textile`,
 * and runs `textile dev` on it until the starter bot has answered a message. The relay is a fake on
 * this computer, which takes the login and the bot made up here, so nothing reaches Textile or Discord.
 *
 * It leaves the tarball in apps/cli/dist/npm, so what gets published is what was verified.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { WebSocketServer } from 'ws'
import { pack } from './pack.ts'

const BOT = { id: '345678901234567890', username: 'Textile Test', discriminator: '0', avatar: null }
/** The project's own bot, which `textile dev` leaves alone. */
const MAIN_BOT_ID = '456789012345678901'
const CHANNEL = '123456789012345678'
const DEADLINE_MS = 60_000

/** Everything the tarball may hold. */
const CONTENTS =
  /^package\/(package\.json|README\.md|LICENSE|THIRD_PARTY_NOTICES\.txt|dist\/[\w-]+\.js|dist\/runtime\.json|types\/(textile|project)\.d\.ts)$/
const REQUIRED = [
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.txt',
  'dist/bin.js',
  'dist/runtime.json',
  'types/textile.d.ts',
  'types/project.d.ts',
]

const say = (line: string) => process.stdout.write(`${line}\n`)

/** What the relay answers each tool that deploying calls. */
const ANSWERS: Readonly<Record<string, object>> = {
  discord_workflow_list: { workflows: [], changes: [] },
  discord_workflow_publish: { revision: 1, warnings: [] },
  discord_workflow_enable: { revision: 1, route: null, schedules: [] },
}

/** Someone mentions the bot, as a run's input. */
const MENTION = {
  user: { ...BOT, bot: true },
  event: {
    t: 'MESSAGE_CREATE',
    d: {
      id: '900000000000000002',
      channel_id: CHANNEL,
      guild_id: '223456789012345678',
      author: { id: '234567890123456789', username: 'someone', discriminator: '0', avatar: null },
      content: `<@${BOT.id}>`,
      timestamp: '2026-01-01T00:00:00.000Z',
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions: [BOT],
      mention_roles: [],
      attachments: [],
      embeds: [],
      pinned: false,
      type: 0,
    },
  },
}

/** A relay that deploys anything, then sends the computer that develops the bot a mention of it. */
const fakeRelay = async () => {
  /** What the bot posted to Discord. */
  const posted: unknown[] = []
  const outcome = Promise.withResolvers<{ readonly outcome: string }>()
  const server = createServer(async (request, response) => {
    // `textile dev` asks over plain HTTP first whether it may connect.
    if (request.method === 'GET') return response.writeHead(426).end()
    const { id, params } = (await json(request)) as {
      readonly id: number
      readonly params: { readonly name: string }
    }
    const result = { structuredContent: { data: ANSWERS[params.name] } }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', (socket, { url }: IncomingMessage) => {
    assert.equal(url, `/agents/dev/hello?bot_id=${BOT.id}`)
    socket.on('message', (data) => {
      const sent = JSON.parse(String(data))
      if (sent.outcome !== undefined) return outcome.resolve(JSON.parse(sent.outcome))
      if (sent.call === undefined) return
      const body = JSON.parse(Buffer.from(sent.body ?? '', 'base64').toString() || 'null')
      posted.push({ request: `${sent.method} ${sent.url}`, content: body?.content })
      const message = { ...MENTION.event.d, id: '900000000000000003', author: BOT, ...body }
      socket.send(
        JSON.stringify({
          call: sent.call,
          status: 200,
          headers: [['content-type', 'application/json']],
          body: Buffer.from(JSON.stringify(message)).toString('base64'),
        }),
      )
    })
    socket.send(JSON.stringify({ run: 'run-1', input: JSON.stringify(MENTION) }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    posted,
    outcome: outcome.promise,
    close: () => {
      for (const socket of sockets.clients) socket.terminate()
      server.closeAllConnections()
      server.close()
    },
  }
}

/** Check what the tarball holds, and its manifest. */
const checkContents = (tarball: string, dependencies: object) => {
  const tar = (...args: string[]) =>
    execFileSync('tar', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const files = tar('-tzf', tarball).trim().split('\n')
  for (const file of REQUIRED) assert.ok(files.includes(`package/${file}`), `it lacks ${file}`)
  assert.deepEqual(
    files.filter((file) => !CONTENTS.test(file)),
    [],
    'it holds files it should not',
  )
  const text = tar('-xzOf', tarball)
  for (const path of [process.cwd(), homedir(), 'sourceMappingURL=']) {
    assert.ok(!text.includes(path), `it names ${path}`)
  }
  const manifest = tar('-xzOf', tarball, 'package/package.json')
  assert.doesNotMatch(manifest, /workspace:|@textile\//)
  const { private: unpublishable, dependencies: kept } = JSON.parse(manifest)
  assert.equal(unpublishable, undefined)
  assert.deepEqual(kept, dependencies)
  say(`Packed ${files.length} files:\n  ${files.sort().join('\n  ')}`)
}

/** Run `textile dev` in `directory` until its bot answered the relay's message, then press Ctrl-C. */
const develop = async (textile: string, directory: string, env: NodeJS.ProcessEnv) => {
  const relay = await fakeRelay()
  await writeFile(
    join(directory, 'login.json'),
    JSON.stringify({ resource: relay.url, client_id: 'client', access_token: 'made-up' }),
  )
  const running = spawn(textile, ['dev', '--yes'], {
    cwd: directory,
    env: { ...env, DISCORD_MCP_CONFIG_DIR: directory },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  for (const stream of [running.stdout, running.stderr]) {
    stream.on('data', (chunk) => {
      output += chunk
    })
  }
  const exited = new Promise<number | null>((resolve) => running.on('exit', resolve))
  const late = setTimeout(() => running.kill('SIGKILL'), DEADLINE_MS)
  try {
    const first = await Promise.race([relay.outcome, exited])
    assert.ok(typeof first === 'object' && first !== null, `textile dev stopped early:\n${output}`)
    assert.equal(first.outcome, 'completed', output)
    assert.deepEqual(relay.posted, [
      {
        request: `POST https://discord.com/api/v10/channels/${CHANNEL}/messages`,
        content: 'Hello!',
      },
    ])
    running.kill('SIGINT')
    await exited
    say(output.trim().replace(/^/gm, '  '))
  } finally {
    clearTimeout(late)
    running.kill('SIGKILL')
    relay.close()
  }
}

const { tarball, manifest } = await pack()
checkContents(tarball, manifest.dependencies)

const work = await mkdtemp(join(tmpdir(), 'textile-cli-'))
try {
  // Nobody's npm login or Textile credentials, here or in what it runs.
  const npmrc = join(work, 'npmrc')
  await writeFile(npmrc, '')
  const {
    DISCORD_BOT_TOKEN: _bot,
    TEXTILE_URL: _relay,
    NODE_AUTH_TOKEN: _npm,
    ...inherited
  } = process.env
  const env = { ...inherited, NPM_CONFIG_USERCONFIG: npmrc }
  const prefix = join(work, 'global')
  await mkdir(prefix)
  execFileSync(
    'npm',
    ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', tarball],
    { cwd: work, env, stdio: 'inherit' },
  )
  const textile = join(prefix, 'bin/textile')
  const project = join(work, 'bot')
  await mkdir(project)
  const run = (...args: string[]) =>
    spawnSync(textile, args, { cwd: project, env, encoding: 'utf8' })

  assert.match(run().stderr, /^Name a command\.\n\nUsage: textile <command>/)
  assert.equal(run('--version').stdout, `${manifest.version}\n`)
  say(`Installed textile ${manifest.version}, which prints its version and usage.`)

  const { status, stderr } = run('init', MAIN_BOT_ID)
  assert.equal(status, 0, stderr)
  assert.deepEqual((await readdir(project, { recursive: true })).sort(), [
    '.gitignore',
    'package.json',
    'src',
    'src/hello.ts',
    'textile-types',
    'textile-types/project.d.ts',
    'textile-types/textile.d.ts',
    'textile.toml',
    'tsconfig.json',
  ])
  assert.match(await readFile(join(project, 'textile.toml'), 'utf8'), new RegExp(MAIN_BOT_ID))
  say('textile init wrote a project.')

  await appendFile(join(project, 'textile.toml'), `\n[env.dev]\napplication_id = "${BOT.id}"\n`)
  say('textile dev, until the starter bot answered a mention:')
  await develop(textile, project, env)
  say(`Verified ${tarball}`)
} finally {
  await rm(work, { recursive: true, force: true })
}
