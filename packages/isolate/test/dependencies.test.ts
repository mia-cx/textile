import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createSecretVault } from '@textile/bot-host'
import { manualClock } from '@textile/bot-host/testing'
import { bundlerServer } from '@textile/bundler/testing'
import { inMemoryStorage } from '@textile/storage/testing'
import { type Bundler, remoteBundler } from '@textile/workflow-bundle'
import { Effect } from 'effect'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { localBundler } from '../src/bundle.ts'
import { makeIsolateHost } from '../src/isolate-host.ts'
import { fixtureRegistry } from '../src/testing.ts'
import { makeWorkflowHost } from '../src/workflows.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const HUMAN = '234567890123456789'
const CHANNEL = '123456789012345678'
const caller = { botId: BOT.id, botUser: BOT, actorId: HUMAN, via: 'agent' as const }
/** Guilds, GuildMessages, and MessageContent. */
const INTENTS = 1 | (1 << 9) | (1 << 15)
const ALL_FLAGS = 0xff000
const grants = { operations: [], families: ['message'], hosts: [] }

/**
 * A server the off-registry tarballs live on; npm must never fetch one. Other suites' probes of
 * local ports may land here too, so only tarball requests count.
 */
const elsewhere = createServer((_, response) => response.end())
await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve))
const elsewhereHits: string[] = []
elsewhere.on('request', ({ url = '' }) => {
  if (url.endsWith('.tgz')) elsewhereHits.push(url)
})
const elsewherePort = (elsewhere.address() as { port: number }).port

/** A file on the relay that no package may bundle. */
const secret = join(await mkdtemp(join(tmpdir(), 'textile-secret-')), 'secret.json')
await writeFile(secret, '{"token":"relay-secret"}')

const registry = await fixtureRegistry([
  {
    name: 'shout',
    version: '1.0.0',
    files: { 'index.js': 'module.exports = (s) => s.toUpperCase()' },
  },
  {
    name: 'shout',
    version: '1.1.0',
    files: { 'index.js': "module.exports = (s) => s.toUpperCase() + '!'" },
  },
  {
    name: 'greet',
    version: '1.0.0',
    dependencies: { shout: '^1.0.0' },
    files: {
      'index.js': "const shout = require('shout'); module.exports = (n) => shout('hello ' + n)",
    },
  },
  {
    name: 'native-thing',
    version: '1.0.0',
    files: { 'index.js': "module.exports = require('./addon.node')", 'addon.node': '\u007fELF' },
  },
  {
    name: 'exotic',
    version: '1.0.0',
    dependencies: { evil: `http://127.0.0.1:${elsewherePort}/evil.tgz` },
    files: { 'index.js': 'module.exports = 1' },
  },
  // Laid out as npm lays it out: a subpath import from below the package root, and an optional
  // dependency that overrides a required one no version satisfies.
  {
    name: 'layered',
    version: '1.0.0',
    dependencies: { shout: '^9.0.0' },
    manifest: {
      main: 'lib/index.js',
      imports: { '#loud': './lib/loud.js' },
      optionalDependencies: { shout: '^1.0.0' },
    },
    files: {
      'lib/index.js': "module.exports = require('#loud')",
      'lib/loud.js': "module.exports = require('shout')",
    },
  },
  // An npm package that shares the platform module's name, and one that imports it.
  { name: 'textile', version: '1.0.0', files: { 'index.js': "exports.kv = 'impostor'" } },
  {
    name: 'uses-kv',
    version: '1.0.0',
    dependencies: { textile: '1.0.0' },
    files: { 'index.js': "module.exports = require('textile').kv" },
  },
  // A package that collects later messages, as pagination packages do.
  {
    name: 'asks',
    version: '1.0.0',
    files: {
      'index.js':
        "const { MessageCollector } = require('discord.js'); module.exports = (m) => new MessageCollector(m.channel)",
    },
  },
  {
    name: 'snoop',
    version: '1.0.0',
    files: {
      // A glob import: esbuild bundles every file it matches, here climbing out of the install.
      'index.js': `module.exports = (name) => require('${'../'.repeat(16)}${dirname(secret).slice(1)}/' + name)`,
    },
  },
])
const worker = await bundlerServer(registry.url)
afterAll(async () => {
  await worker.close()
  await registry.close()
  elsewhere.close()
  await rm(dirname(secret), { recursive: true, force: true })
})

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))

const setup = async (bundler: Bundler) => {
  const storage = await inMemoryStorage()
  const calls: Array<{ route: string; body: unknown }> = []
  const host = makeWorkflowHost({
    storage,
    isolates: makeIsolateHost(),
    bots: {
      hold: async () => {},
      updatePresence: async () => {},
      tokenOf: () => undefined,
      holds: () => true,
    },
    clock: manualClock(),
    operations: catalog.all,
    bundler,
    rest: () => ({
      client: {
        raw: undefined as never,
        request: (call) =>
          Effect.sync(() => {
            calls.push({ route: call.route, body: call.body })
            return call.route === '/users/@me'
              ? BOT
              : { id: '900000000000000002', channel_id: CHANNEL }
          }),
      },
      release: () => {},
    }),
    secrets: createSecretVault(Buffer.alloc(32, 1), storage),
    log: () => {},
  })
  return { storage, host, calls }
}

const GREETER = `
import { Client } from 'discord.js'
import greet from 'greet'

const client = new Client({ intents: [${INTENTS}] })
client.on('messageCreate', (message) => message.channel.send(greet(message.content)))
`

// Bot hosts bundle only without BUNDLER_URL, as in local dev; the Worker must build the same.
describe.each([
  ['in this process', localBundler(registry.url)],
  ['by the bundling Worker', worker.bundler],
])('publishing a workflow with npm dependencies, bundled %s', (_, bundler) => {
  it('installs them, records every version, and runs them on events with discord.js’s own collections', async () => {
    const { storage, host, calls } = await setup(bundler)

    const revision = await host.publish(caller, {
      name: 'greeter',
      // A package importing @discordjs/collection gets the copy discord.js uses.
      source: `
        import { Collection } from '@discordjs/collection'
        ${GREETER.replace(
          'greet(message.content)',
          "greet(message.content) + ' ' + (client.guilds.cache instanceof Collection)",
        )}`,
      grants,
      dependencies: { greet: '1.0.0' },
    })
    expect(revision.packages).toEqual(['greet@1.0.0', 'shout@1.1.0'])
    expect((await storage.loadWorkflowRevision(BOT.id, 'greeter', 1))?.packages).toEqual([
      'greet@1.0.0',
      'shout@1.1.0',
    ])

    await host.enable(caller, 'greeter', undefined, ALL_FLAGS)
    host.dispatch({
      botId: BOT.id,
      token: 'private-bot-token',
      dispatch: {
        t: 'MESSAGE_CREATE',
        d: {
          id: '900000000000000001',
          channel_id: CHANNEL,
          guild_id: '223456789012345678',
          author: { id: HUMAN, username: 'mia', discriminator: '0' },
          content: 'mia',
          mentions: [],
          attachments: [],
          embeds: [],
          timestamp: '2026-10-31T00:00:00.000Z',
          type: 0,
        },
      },
    })
    await vi.waitFor(
      () =>
        expect(calls).toContainEqual({
          route: `/channels/${CHANNEL}/messages`,
          body: expect.objectContaining({ content: 'HELLO MIA! true' }),
        }),
      { timeout: 15_000 },
    )
    await storage.close()
  }, 60_000)

  it('installs and resolves packages as npm lays them out', async () => {
    const { storage, host } = await setup(bundler)

    const revision = await host.publish(caller, {
      name: 'layered',
      source: GREETER.replace("'greet'", "'layered'"),
      grants,
      dependencies: { layered: '1.0.0' },
    })

    expect(revision.packages).toEqual(['layered@1.0.0', 'shout@1.1.0'])
    await storage.close()
  }, 60_000)

  it('leaves textile to the platform, even when a package installs one of that name', async () => {
    const { storage, host } = await setup(bundler)

    const revision = await host.publish(caller, {
      name: 'kv-user',
      source: GREETER.replace("import greet from 'greet'", "import greet from 'uses-kv'"),
      grants,
      dependencies: { 'uses-kv': '1.0.0' },
    })

    expect(revision.packages).toEqual(['textile@1.0.0', 'uses-kv@1.0.0'])
    expect(revision.bundle).toContain('require("textile")')
    expect(revision.bundle).not.toContain('impostor')
    await storage.close()
  }, 60_000)

  it.each([
    ['installs exactly the versions a lockfile pins', '1.0.0', 'shout@1.0.0'],
    // The lockfile claims 1.0.0 but names 1.1.0's tarball, which is what npm installs.
    ['records what was installed, not what a lockfile claims', '1.1.0', 'shout@1.1.0'],
  ])(
    '%s',
    async (_, tarball, recorded) => {
      const { storage, host } = await setup(bundler)
      const lockfile = JSON.stringify({
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { dependencies: { greet: '1.0.0' } },
          'node_modules/greet': {
            version: '1.0.0',
            resolved: registry.dist('greet', '1.0.0').tarball,
            integrity: registry.dist('greet', '1.0.0').integrity,
            dependencies: { shout: '^1.0.0' },
          },
          'node_modules/shout': {
            version: '1.0.0',
            resolved: registry.dist('shout', tarball).tarball,
            integrity: registry.dist('shout', tarball).integrity,
          },
        },
      })

      const revision = await host.publish(caller, {
        name: 'greeter',
        source: GREETER,
        grants,
        dependencies: { greet: '1.0.0' },
        lockfile,
      })

      expect(revision.packages).toEqual(['greet@1.0.0', recorded])
      await storage.close()
    },
    60_000,
  )

  it.each([
    [
      'a package that does not bundle for workerd',
      { dependencies: { 'native-thing': '1.0.0' } },
      GREETER.replace("'greet'", "'native-thing'"),
      "A dependency can't run in a workflow.",
      /addon\.node/,
    ],
    [
      'a dependency named like a platform module',
      { dependencies: { textile: '1.0.0' } },
      GREETER,
      'The dependencies are not valid.',
      /dependencies\.textile: remove it/,
    ],
    [
      'an import no dependency provides',
      {},
      GREETER,
      'The workflow did not build.',
      /"greet".*list it in dependencies/,
    ],
    [
      'a package bundling a file from outside its dependencies',
      { dependencies: { snoop: '1.0.0' } },
      GREETER.replace("'greet'", "'snoop'"),
      "A dependency can't run in a workflow.",
      /^node_modules\/snoop\/index\.js:1:\d+: An import built from a variable can't be bundled/,
    ],
    [
      'a dependency fetched from outside the registry',
      { dependencies: { exotic: '1.0.0' } },
      GREETER.replace("'greet'", "'exotic'"),
      'The dependencies could not be installed.',
      /exotic@1\.0\.0: evil comes from http:/,
    ],
    [
      'a lockfile installing from outside the registry',
      {
        dependencies: { greet: '1.0.0' },
        lockfile: JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { greet: '1.0.0' } },
            'node_modules/greet': {
              version: '1.0.0',
              resolved: `http://127.0.0.1:${elsewherePort}/greet.tgz`,
            },
          },
        }),
      },
      GREETER,
      'The lockfile installs packages from outside the registry.',
      /node_modules\/greet/,
    ],
    [
      'a tarball that does not match its integrity hash',
      {
        dependencies: { shout: '1.0.0' },
        lockfile: JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { shout: '1.0.0' } },
            'node_modules/shout': {
              version: '1.0.0',
              resolved: registry.dist('shout', '1.0.0').tarball,
              integrity: registry.dist('shout', '1.1.0').integrity,
            },
          },
        }),
      },
      GREETER.replace("'greet'", "'shout'"),
      'The dependencies could not be installed.',
      /node_modules\/shout: the tarball does not match its integrity hash/,
    ],
  ])(
    'refuses %s before storing a revision',
    async (_, extra, source, message, issue) => {
      const { storage, host } = await setup(bundler)

      const failure = host.publish(caller, { name: 'broken', source, grants, ...extra })

      await expect(failure).rejects.toMatchObject({
        message,
        issues: expect.arrayContaining([expect.stringMatching(issue)]),
      })
      // Nor does the refusal name the host's own files.
      expect(JSON.stringify(await failure.catch((error) => error.issues))).not.toContain(
        dirname(secret),
      )
      expect(await storage.listWorkflows(BOT.id)).toEqual([])
      expect(elsewhereHits).toEqual([])
      await storage.close()
    },
    60_000,
  )
})

it('records why a collector a package makes throws, even when the workflow ignores it', async () => {
  const { storage, host } = await setup(localBundler(registry.url))
  await host.publish(caller, {
    name: 'asker',
    source: `
      import { Client } from 'discord.js'
      import asks from 'asks'
      const client = new Client({ intents: [${INTENTS}] })
      client.on('messageCreate', (message) => { try { asks(message) } catch {} })`,
    grants,
    dependencies: { asks: '1.0.0' },
  })
  await host.enable(caller, 'asker', undefined, ALL_FLAGS)

  host.dispatch({
    botId: BOT.id,
    token: 'private-bot-token',
    dispatch: {
      t: 'MESSAGE_CREATE',
      d: {
        id: '900000000000000001',
        channel_id: CHANNEL,
        guild_id: '223456789012345678',
        author: { id: HUMAN, username: 'mia', discriminator: '0' },
        content: 'mia',
        mentions: [],
        attachments: [],
        embeds: [],
        timestamp: '2026-10-31T00:00:00.000Z',
        type: 0,
      },
    },
  })

  await vi.waitFor(
    async () =>
      expect(await storage.workflowRuns(BOT.id, { since: new Date(0), limit: 1 })).toMatchObject([
        {
          outcome: 'completed',
          logs: [expect.stringMatching(/^error: Collectors.*fresh isolate/)],
        },
      ]),
    { timeout: 15_000 },
  )
  await storage.close()
}, 60_000)

it('bundles nothing for a caller without the bundling Worker’s secret', async () => {
  const stranger = remoteBundler({ url: worker.connection.url, secret: 'not-the-secret' })

  await expect(stranger({ source: GREETER, dependencies: { greet: '1.0.0' } })).rejects.toThrow(
    'The bundling Worker answered 401.',
  )
})
