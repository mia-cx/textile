import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createSecretVault } from '@textile/bot-host'
import { manualClock } from '@textile/bot-host/testing'
import { DiscordApiError, DiscordRateLimitError } from '@textile/core'
import { inMemoryStorage } from '@textile/storage/testing'
import { Effect } from 'effect'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { makeIsolateHost } from '../src/isolate-host.ts'
import { makeWorkflowHost } from '../src/workflows.ts'

const HUMAN = '234567890123456789'
const grants = { operations: [], families: [], hosts: [], agents: [] }

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))
const isolates = makeIsolateHost()
/** Starting it takes seconds, so the tests share it, each with a bot of its own. */
const storage = await inMemoryStorage()
afterAll(() => storage.close())
let bots = 345678901234567890n
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const step of cleanup.splice(0).reverse()) await step()
})

type Body = { readonly name: string; readonly type?: number; readonly description?: string }

/** Discord's list of the bot's global commands, which starts with two no workflow made. */
const fakeDiscord = (botId: string) => {
  const route = `/applications/${botId}/commands`
  const commands = new Map<string, Body>([
    ['1', { name: 'launch', type: 4 }],
    ['2', { name: 'scripted', type: 1, description: 'Made by a script' }],
  ])
  /** Each call that changes commands, as `POST shop` or `DELETE shop`. */
  const calls: string[] = []
  /** The error a call fails with, by how `calls` names it. */
  const failing = new Map<string, DiscordApiError | DiscordRateLimitError>()
  /** Calls Discord does as asked but never answers, by how `calls` names them. */
  const unanswered = new Set<string>()
  /** The error of a call that Discord does as asked all the same, by how `calls` names it. */
  const lost = new Map<string, DiscordApiError>()
  /** What happens as each call arrives. */
  const during = { call: () => {} }
  let made = 0n
  /** An ID as Discord makes them, which holds when. */
  const newId = () => String((BigInt(Date.now() - 1420070400000) << 22n) + made++)
  /** Do as `call` asks, resolving Discord's answer, or undefined when it has no such command. */
  const act = (method: string, id: string, body: Body) => {
    if (method === 'GET') return [...commands].map(([id, command]) => ({ type: 1, ...command, id }))
    if (method === 'DELETE') return commands.delete(id) ? {} : undefined
    const same = [...commands].find(
      ([, { name, type = 1 }]) => name === body.name && type === (body.type ?? 1),
    )
    const taken = same?.[0] ?? newId()
    commands.set(taken, body)
    return { ...body, id: taken }
  }
  const request = (call: { method: string; route: string; body?: unknown }) =>
    Effect.suspend((): Effect.Effect<unknown, DiscordApiError | DiscordRateLimitError> => {
      const id = call.route.slice(route.length + 1)
      const body = call.body as Body
      const label = `${call.method} ${call.method === 'POST' ? body.name : (commands.get(id)?.name ?? id)}`
      calls.push(label)
      during.call()
      const failure = failing.get(label)
      if (failure !== undefined) return Effect.fail(failure)
      const answer = act(call.method, id, body)
      if (unanswered.has(label)) return Effect.never
      const hidden = lost.get(label)
      if (hidden !== undefined) return Effect.fail(hidden)
      return answer === undefined ? Effect.fail(unknownCommand) : Effect.succeed(answer)
    })
  return {
    calls,
    failing,
    unanswered,
    lost,
    during,
    commands,
    /** As a script does, which Textile never hears of. */
    make: (body: Body) => void commands.set(newId(), body),
    service: { request },
    /** What a workflow's commands look like in Discord now, by name. */
    shown: () =>
      Object.fromEntries(
        [...commands.values()]
          .filter(({ name }) => name !== 'launch' && name !== 'scripted')
          .map(({ name, description }) => [name, description]),
      ),
  }
}

const unknownCommand = new DiscordApiError({
  message: 'Unknown application command',
  httpStatus: 404,
  retryable: false,
  issues: [],
})

const unavailable = new DiscordApiError({
  message: 'Service unavailable.',
  httpStatus: 503,
  retryable: true,
  issues: [],
})

/** A bot host for a bot of its own, or for `other`'s, as when two don't know of each other's changes. */
const setup = (other?: {
  readonly botId: string
  readonly discord: ReturnType<typeof fakeDiscord>
}) => {
  const BOT = {
    id: other?.botId ?? String(bots++),
    username: 'textile',
    discriminator: '0',
    bot: true,
  }
  const discord = other?.discord ?? fakeDiscord(BOT.id)
  const logged: string[] = []
  const host = makeWorkflowHost({
    storage,
    isolates,
    bots: {
      hold: async () => {},
      follow: () => {},
      updatePresence: vi.fn(),
      tokenOf: () => 'private-bot-token',
      holds: () => false,
    },
    clock: manualClock(),
    operations: catalog.all,
    rest: () => ({ client: discord.service, release: () => {} }),
    secrets: createSecretVault(Buffer.alloc(32, 1), storage),
    log: (line) => logged.push(line),
  })
  cleanup.push(() => host.close())
  const caller = {
    botId: BOT.id,
    botUser: BOT,
    actorId: HUMAN,
    via: 'agent' as const,
    discord: discord.service,
  }
  /** Publish workflow `name`, whose Client's `commands` option is the code `commands`. */
  const publish = (name: string, commands: string) =>
    host.publish(caller, {
      name,
      grants,
      source: `
        import { Client, ContextMenuCommandBuilder, SlashCommandBuilder } from 'discord.js'
        import { defineSettings } from 'textile'
        const slash = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description)
        const autorole = defineSettings({
          name: 'autorole',
          description: 'Give new members a role',
          settings: { role: { type: 'role', description: 'The role' } },
        })
        const client = new Client({ intents: [], commands: ${commands} })
        client.on('interactionCreate', () => {})
      `,
    })
  const enable = (name: string, revision?: number) => host.enable(caller, name, revision, 0)
  const deploy = async (name: string, commands: string) => {
    await publish(name, commands)
    return enable(name)
  }
  const running = async () =>
    (await storage.enabledRevisions(BOT.id)).map(({ name, revision }) => `${name} ${revision}`)
  return { botId: BOT.id, logged, host, discord, caller, publish, enable, deploy, running }
}

it('stores builders, plain objects, and a feature’s command as the JSON Discord takes', async () => {
  const { botId, publish } = setup()
  await publish(
    'mixed',
    `[
      slash('shop', 'Open the shop'),
      new ContextMenuCommandBuilder().setName('Report message').setType(3),
      { name: 'ban', description: 'Ban someone', defaultMemberPermissions: ['BanMembers'],
        options: [{ type: 6, name: 'who', description: 'Whom to ban', required: true }] },
      autorole.command,
    ]`,
  )
  expect((await storage.loadWorkflowRevision(botId, 'mixed'))?.commands).toMatchObject([
    { name: 'shop', type: 1, description: 'Open the shop' },
    { name: 'Report message', type: 3 },
    {
      name: 'ban',
      type: 1,
      default_member_permissions: '4',
      options: [{ type: 6, name: 'who', description: 'Whom to ban', required: true }],
    },
    { name: 'autorole', type: 1, default_member_permissions: '32' },
  ])
})

it.each([
  [
    'the same name and type twice',
    "[slash('shop', 'a'), slash('shop', 'b')]",
    '/shop more than once',
  ],
  [
    'a name no slash command has',
    "[{ name: 'My Shop', description: 'a' }]",
    'commands[0] (My Shop): its name',
  ],
  [
    'a name no slash command has, of no stated type',
    "[{ name: 'My Shop', description: 'a', type: null }]",
    'commands[0] (My Shop): its name',
  ],
  [
    'an option with a name no option has, in a subcommand',
    "[{ name: 'shop', description: 'a', options: [{ type: 1, name: 'buy', description: 'a', options: [{ type: 3, name: 'My Item', description: 'a' }] }] }]",
    'commands[0] (shop).options[0] (buy).options[0] (My Item): its name',
  ],
  [
    'a slash command without a description',
    "[{ name: 'shop' }]",
    'commands[0] (shop): its description',
  ],
  [
    'a builder left unfinished',
    "[new SlashCommandBuilder().setName('shop')]",
    'commands[0] (shop)',
  ],
  [
    'an option without a description',
    "[{ name: 'shop', description: 'a', options: [{ type: 3, name: 'item' }] }]",
    'commands[0] (shop).options[0] (item): its description',
  ],
  ['something that is no command', '[null]', 'commands[0]'],
  ['commands outside a list', "slash('shop', 'a')", 'must be an array'],
  [
    'an entry point command',
    "[{ name: 'launch', description: 'a', type: 4, handler: 1 }]",
    'PRIMARY_ENTRY_POINT',
  ],
])('refuses to publish %s, naming it', async (_, commands, said) => {
  const { publish } = setup()
  const refused = await publish('shop', commands).then(
    () => 'published',
    ({ message, issues }) => [message, ...issues].join('\n'),
  )
  expect(refused).toContain(said)
})

it('registers what changed, removes what is gone, and leaves the bot’s other commands alone', async () => {
  const { discord, enable, deploy, host, caller } = setup()
  await deploy('shop', "[slash('shop', 'v1'), slash('sell', 'v1')]")
  expect(discord.shown()).toEqual({ shop: 'v1', sell: 'v1' })

  await deploy('shop', "[slash('shop', 'v2'), slash('sell', 'v1')]")
  await deploy('shop', "[slash('shop', 'v2')]")
  expect(discord.calls.splice(0)).toEqual(['POST shop', 'POST sell', 'POST shop', 'DELETE sell'])

  // The same commands again, in a new revision and the old one.
  await deploy('shop', "[slash('shop', 'v2')]")
  await enable('shop', 3)
  expect(discord.calls).toEqual([])

  // A rollback.
  await enable('shop', 1)
  expect(discord.shown()).toEqual({ shop: 'v1', sell: 'v1' })

  await host.disable(caller, 'shop')
  expect(discord.shown()).toEqual({})
  await enable('shop')
  expect(discord.shown()).toEqual({ shop: 'v2' })
  await host.delete(caller, 'shop')
  expect([...discord.commands.values()].map(({ name }) => name)).toEqual(['launch', 'scripted'])
})

it('keeps the running revision when Discord refuses a command, says which and why, and goes on from there', async () => {
  const { discord, publish, enable, deploy, running } = setup()
  await deploy('shop', "[slash('shop', 'v1'), slash('sell', 'v1')]")
  await publish('shop', "[slash('shop', 'v2'), slash('buy', 'v2')]")
  discord.failing.set(
    'POST buy',
    new DiscordApiError({
      message: 'Discord rejected the request body.',
      httpStatus: 400,
      retryable: false,
      issues: ['name: not that one'],
    }),
  )

  await expect(enable('shop')).rejects.toMatchObject({
    message:
      "Revision 2 of workflow shop was not enabled. Discord didn't register /buy. Discord rejected the request body. name: not that one.",
    issues: [
      'Registered for it already: /shop.',
      expect.stringContaining('Revision 1 stays enabled and running.'),
    ],
  })
  expect(await running()).toEqual(['shop 1'])
  expect(discord.shown()).toEqual({ shop: 'v2', sell: 'v1' })

  // Back to what runs, or on to what was asked.
  await enable('shop', 1)
  expect(discord.shown()).toEqual({ shop: 'v1', sell: 'v1' })
  discord.failing.clear()
  await enable('shop', 2)
  expect(await running()).toEqual(['shop 2'])
  expect(discord.shown()).toEqual({ shop: 'v2', buy: 'v2' })
})

const NEXT_CHANGE =
  "Textile tries again the next time any of the bot's workflows is enabled, disabled, or deleted."

it('stops a workflow even while Discord can’t be reached, warns of its commands, and removes them with the next change', async () => {
  const { discord, host, caller, publish, deploy, enable, running, logged } = setup()
  await deploy('shop', "[slash('shop', 'v1')]")
  discord.failing.set('DELETE shop', unavailable)

  expect(await host.disable(caller, 'shop')).toEqual({
    warnings: [`Discord may still show /shop. ${NEXT_CHANGE}`],
  })
  expect(logged).toContainEqual(expect.stringContaining('Service unavailable.'))
  expect(await running()).toEqual([])
  // Dropped by the change before, which warned of it.
  expect(await host.delete(caller, 'shop')).toEqual({ warnings: [] })
  await expect(host.delete(caller, 'shop')).rejects.toThrow('No workflow is named shop.')

  discord.failing.clear()
  await publish('shop', "[slash('shop', 'new')]")
  await deploy('other', '[]')
  expect(discord.shown()).toEqual({})
  await enable('shop')
  expect(discord.shown()).toEqual({ shop: 'new' })
})

it('enables and removes what it can, whatever an earlier change left that Discord won’t remove', async () => {
  const { discord, host, caller, deploy, running } = setup()
  await deploy('shop', "[slash('a', '1'), slash('b', '1')]")
  discord.failing.set('DELETE a', unavailable)
  discord.failing.set('DELETE b', unavailable)
  await host.disable(caller, 'shop')

  discord.failing.delete('DELETE b')
  expect(await deploy('other', "[slash('c', '1')]")).toMatchObject({ warnings: [] })
  expect(await running()).toEqual(['other 1'])
  expect(discord.shown()).toEqual({ a: '1', c: '1' })
})

it('says a workflow stopped though storage failed as its commands were removed', async () => {
  const { discord, host, caller, deploy, running } = setup()
  await deploy('shop', "[slash('shop', 'v1')]")
  vi.spyOn(storage, 'registeredCommands').mockRejectedValueOnce(new Error('connection lost'))

  expect(await host.disable(caller, 'shop')).toEqual({
    warnings: [`Discord may still show /shop. ${NEXT_CHANGE}`],
  })
  expect(await running()).toEqual([])
  await deploy('other', '[]')
  expect(discord.shown()).toEqual({})
})

it('leaves a script’s command alone after Discord failed to answer for one of its name', async () => {
  const { discord, publish, enable, deploy } = setup()
  await publish('clash', "[slash('scripted', 'mine')]")
  discord.failing.set('POST scripted', unavailable)
  await expect(enable('clash')).rejects.toThrow('/scripted')

  discord.failing.clear()
  await deploy('other', '[]')
  expect([...discord.commands.values()].map(({ name }) => name)).toEqual(['launch', 'scripted'])
})

it('removes a command that Discord made again under another ID, without ever answering', async () => {
  const { discord, host, caller, enable, deploy } = setup()
  await deploy('shop', "[slash('shop', 'v1')]")
  discord.lost.set('DELETE shop', unavailable).set('POST shop', unavailable)
  await host.disable(caller, 'shop')
  await expect(enable('shop')).rejects.toThrow('/shop')
  expect(discord.shown()).toEqual({ shop: 'v1' })

  // Asked again a minute later, in vain: what Discord made since the first time still counts.
  const { now } = Date
  vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000)
  discord.failing.set('POST shop', unavailable)
  await expect(enable('shop')).rejects.toThrow('/shop')

  await deploy('other', '[]')
  expect(discord.shown()).toEqual({})
})

it('leaves a command alone that a script made after Textile last asked for one of its name', async () => {
  const { discord, publish, enable, deploy } = setup()
  await publish('shop', "[slash('shop', 'v1')]")
  discord.failing.set('POST shop', unavailable)
  await expect(enable('shop')).rejects.toThrow('/shop')

  const { now } = Date
  vi.spyOn(Date, 'now').mockImplementation(() => now() + 60 * 60 * 1000)
  discord.make({ name: 'shop', type: 1, description: 'scripted' })
  // Trying in vain to remove it asks Discord for no command.
  discord.failing.set('GET ', unavailable)
  await deploy('other', '[]')
  discord.failing.clear()
  await deploy('other', '[]')
  expect(discord.shown()).toEqual({ shop: 'scripted' })
})

it('leaves a script’s command alone however long Discord refuses the workflow’s', async () => {
  const { discord, publish, enable, deploy } = setup()
  await publish('shop', "[slash('shop', 'v1')]")
  discord.failing.set(
    'POST shop',
    new DiscordApiError({ message: 'No.', httpStatus: 400, retryable: false, issues: [] }),
  )
  await expect(enable('shop')).rejects.toThrow('/shop')

  const { now } = Date
  const hours = { passed: 1 }
  vi.spyOn(Date, 'now').mockImplementation(() => now() + hours.passed * 60 * 60 * 1000)
  discord.make({ name: 'shop', type: 1, description: 'scripted' })
  hours.passed = 24
  await expect(enable('shop')).rejects.toThrow('/shop')
  await deploy('other', '[]')
  expect(discord.shown()).toEqual({ shop: 'scripted' })
})

it('removes both the command a script renamed and the one Discord then made without an answer', async () => {
  const { discord, publish, enable, deploy, host, caller } = setup()
  await deploy('shop', "[slash('shop', 'v1')]")
  const id = [...discord.commands].find(([, { name }]) => name === 'shop')?.[0] ?? ''
  discord.commands.set(id, { name: 'buy', type: 1, description: 'renamed' })
  await publish('shop', "[slash('shop', 'v2')]")
  discord.lost.set('POST shop', unavailable)
  await expect(enable('shop')).rejects.toThrow('/shop')
  expect(discord.shown()).toEqual({ buy: 'renamed', shop: 'v2' })

  await host.disable(caller, 'shop')
  expect(discord.shown()).toEqual({})
})

it('removes a command that Discord made without an answer, long after it was asked', async () => {
  const { discord, publish, enable, deploy } = setup()
  await publish('shop', "[slash('shop', 'v1')]")
  const { now } = Date
  let passed = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now() + passed)
  // Storage was slow to note it, and then Discord to make it.
  discord.during.call = () => {
    passed += 50_000
  }
  discord.lost.set('POST shop', unavailable)
  await expect(enable('shop')).rejects.toThrow('/shop')

  discord.during.call = () => {}
  await deploy('other', '[]')
  expect(discord.shown()).toEqual({})
})

it('removes a command it registered, whatever a script named it since', async () => {
  const { discord, host, caller, deploy } = setup()
  await deploy('shop', "[slash('shop', 'v1')]")
  const id = [...discord.commands].find(([, { name }]) => name === 'shop')?.[0] ?? ''
  discord.commands.set(id, { name: 'buy', type: 1, description: 'renamed' })
  discord.failing.set('DELETE buy', unavailable)
  await host.disable(caller, 'shop')

  discord.failing.clear()
  await deploy('other', '[]')
  expect(discord.shown()).toEqual({})
})

it('removes a command that an earlier try made, though the last one was refused', async () => {
  const { discord, publish, enable, deploy } = setup()
  await publish('shop', "[slash('shop', 'v1')]")
  discord.lost.set(
    'POST shop',
    new DiscordApiError({ message: 'No.', httpStatus: 400, retryable: false, issues: [] }),
  )
  await expect(enable('shop')).rejects.toThrow('/shop')
  expect(discord.shown()).toEqual({ shop: 'v1' })

  await deploy('other', '[]')
  expect(discord.shown()).toEqual({})
})

it('lets one of two hosts enable a command that both register, and shows the winner’s', async () => {
  const one = setup()
  const two = setup(one)
  await one.publish('first', "[slash('shop', 'first')]")
  await one.publish('second', "[slash('shop', 'second')]")

  // The second is enabled in full once the first saw that nobody declares it.
  const { registeredCommands } = storage
  vi.spyOn(storage, 'registeredCommands').mockImplementationOnce(async (botId) => {
    await two.enable('second')
    return registeredCommands(botId)
  })
  await expect(one.enable('first')).rejects.toThrow(
    'Workflow first was not enabled: workflow second is enabled and declares /shop too',
  )
  expect(await one.running()).toEqual(['second 1'])
  expect(one.discord.shown()).toEqual({ shop: 'second' })
})

it('makes room for the next try when a leftover held the place of a command', async () => {
  const { discord, host, caller, publish, enable, deploy } = setup()
  await deploy('old', "[slash('old', '1')]")
  discord.failing.set('DELETE old', unavailable)
  await host.delete(caller, 'old')
  discord.failing.clear()

  await publish('new', "[slash('new', '1')]")
  // Discord takes no more commands until one is gone.
  const full = new DiscordApiError({
    message: 'Maximum number of application commands reached (100).',
    httpStatus: 400,
    retryable: false,
    issues: [],
  })
  discord.failing.set('POST new', full)
  discord.during.call = () => {
    if (discord.shown().old === undefined) discord.failing.clear()
  }
  await expect(enable('new')).rejects.toThrow("Discord didn't register /new. Maximum number")
  await enable('new')
  expect(discord.shown()).toEqual({ new: '1' })
})

it('marks nothing once a slow storage read took its time', async () => {
  const { publish, enable, running } = setup()
  await publish('shop', "[slash('shop', 'v1')]")
  const { now } = Date
  let passed = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now() + passed)
  const { registeredCommands } = storage
  vi.spyOn(storage, 'registeredCommands').mockImplementation(async (botId) => {
    passed += 90_000
    return registeredCommands(botId)
  })
  const marked = vi.spyOn(storage, 'storeRegisteredCommand')

  await expect(enable('shop')).rejects.toThrow('It took longer than 80 seconds')
  expect(marked).not.toHaveBeenCalled()
  expect(await running()).toEqual([])
})

it('sends a command again when storage never heard that Discord took it, or removed it', async () => {
  const { discord, publish, enable, deploy, host, caller } = setup()
  await deploy('shop', "[slash('shop', 'v1')]")
  await publish('shop', "[slash('shop', 'v2')]")
  const lost = () => Promise.reject(new Error('connection lost'))

  const { storeRegisteredCommand } = storage
  // What it notes before asking Discord is stored, and what Discord answered isn't.
  vi.spyOn(storage, 'storeRegisteredCommand')
    .mockImplementationOnce(storeRegisteredCommand)
    .mockImplementationOnce(lost)
  await expect(enable('shop', 2)).rejects.toThrow('connection lost')
  expect(discord.shown()).toEqual({ shop: 'v2' })
  await enable('shop', 1)
  expect(discord.shown()).toEqual({ shop: 'v1' })

  vi.spyOn(storage, 'deleteRegisteredCommand').mockImplementationOnce(lost)
  await host.disable(caller, 'shop')
  expect(discord.shown()).toEqual({})
  await enable('shop', 1)
  expect(discord.shown()).toEqual({ shop: 'v1' })
})

it('gives up on a call Discord never answers, and later removes the command it took anyway', async () => {
  const { discord, publish, enable, deploy } = setup()
  await publish('shop', "[slash('shop', 'v1')]")
  const { timeout } = AbortSignal
  // The one wait here as long as a Discord call may take, 25 seconds, ends at once.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 25_000 ? 50 : ms))
  discord.unanswered.add('POST shop')

  await expect(enable('shop')).rejects.toMatchObject({
    message: expect.stringContaining(
      "Discord didn't register /shop. Discord took too long to answer.",
    ),
  })
  expect(discord.shown()).toEqual({ shop: 'v1' })
  await deploy('other', '[]')
  expect(discord.shown()).toEqual({})
})

it('leaves a script’s command alone that a workflow failed to take over', async () => {
  const { discord, publish, enable, deploy } = setup()
  await publish('clash', "[slash('scripted', 'mine')]")
  discord.failing.set(
    'POST scripted',
    new DiscordApiError({ message: 'No.', httpStatus: 400, retryable: false, issues: [] }),
  )
  await expect(enable('clash')).rejects.toThrow('/scripted')
  await deploy('other', '[]')
  expect([...discord.commands.values()].map(({ name }) => name)).toEqual(['launch', 'scripted'])
})

it('stops asking Discord, and switches nothing, once enabling took too long, and goes on when asked again', async () => {
  const { discord, publish, enable, running } = setup()
  await publish('shop', "[slash('a', '1'), slash('b', '1'), slash('c', '1'), slash('d', '1')]")
  const { now } = Date
  let passed = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now() + passed)
  discord.during.call = () => {
    passed += 30_000
  }

  await expect(enable('shop')).rejects.toMatchObject({
    message:
      "Revision 1 of workflow shop was not enabled. Discord didn't register /d. It took longer than 80 seconds, so Textile stopped there.",
    issues: [
      'Registered for it already: /a, /b, /c.',
      expect.stringContaining('Enable revision 1 again to go on from there.'),
    ],
  })
  expect(discord.calls.splice(0)).toEqual(['POST a', 'POST b', 'POST c'])
  expect(await running()).toEqual([])

  await enable('shop')
  expect(discord.calls).toEqual(['POST d'])
  expect(await running()).toEqual(['shop 1'])

  // The last command may be the one that took too long.
  await publish('slow', "[slash('e', '1')]")
  discord.during.call = () => {
    passed += 90_000
  }
  await expect(enable('slow')).rejects.toThrow('It took longer than 80 seconds')
  expect(await running()).toEqual(['shop 1'])
})

it('leaves a command alone that a script renamed and another workflow then declared', async () => {
  const { discord, deploy, host, caller } = setup()
  await deploy('first', "[slash('shop', 'first')]")
  const id = [...discord.commands].find(([, { name }]) => name === 'shop')?.[0] ?? ''
  discord.commands.set(id, { name: 'buy', type: 1, description: 'renamed' })

  await deploy('second', "[slash('buy', 'second')]")
  await host.disable(caller, 'first')
  expect(discord.shown()).toEqual({ buy: 'second' })
})

it("puts the running revision's commands back when the switch is refused", async () => {
  const { discord, publish, enable, deploy, running } = setup()
  await deploy('shop', "[slash('shop', 'v1')]")
  await publish('shop', "[slash('shop', 'v2'), slash('buy', 'v2')]")

  vi.spyOn(storage, 'setEnabledRevision').mockResolvedValueOnce(false)
  await expect(enable('shop')).rejects.toThrow('deleted or replaced')
  expect(await running()).toEqual(['shop 1'])
  expect(discord.shown()).toEqual({ shop: 'v1' })

  vi.spyOn(storage, 'setEnabledRevision').mockImplementationOnce(async () => {
    discord.failing.set('POST shop', unavailable)
    return false
  })
  await expect(enable('shop')).rejects.toMatchObject({
    issues: expect.arrayContaining([
      "What runs still needs its commands back. Discord didn't register /shop. Service unavailable. Enable the running revision of its workflow again to put them back.",
    ]),
  })
})

it('runs the new revision though an old command stays, and warns of it', async () => {
  const { discord, enable, deploy, running } = setup()
  await deploy('shop', "[slash('shop', 'v1'), slash('sell', 'v1')]")
  discord.failing.set('DELETE sell', unavailable)

  expect(await deploy('shop', "[slash('shop', 'v1')]")).toMatchObject({
    revision: 2,
    warnings: [`Discord may still show /sell. ${NEXT_CHANGE}`],
  })
  expect(await running()).toEqual(['shop 2'])

  discord.failing.clear()
  await enable('shop')
  expect(discord.shown()).toEqual({ shop: 'v1' })
})

it('waits out a short rate limit, and gives up on a long one', async () => {
  const { discord, publish, enable } = setup()
  const limited = (retryAfterMs: number) =>
    new DiscordRateLimitError({ message: 'Too many creates.', retryAfterMs, global: false })
  await publish('shop', "[slash('shop', 'v1')]")

  discord.failing.set('POST shop', limited(24 * 60 * 60 * 1000))
  await expect(enable('shop')).rejects.toThrow(/\/shop\. Too many creates\. Try again after 2/)

  discord.failing.set('POST shop', limited(50))
  const enabling = enable('shop')
  await vi.waitFor(() => expect(discord.calls.length).toBeGreaterThan(2))
  discord.failing.clear()
  await enabling
  expect(discord.shown()).toEqual({ shop: 'v1' })
})

it('lets one enabled workflow declare a command, even when two ask at once', async () => {
  const { discord, host, caller, publish, enable, running } = setup()
  await publish('first', "[slash('shop', 'first')]")
  await publish('second', "[slash('shop', 'second')]")

  const [won, lost] = await Promise.allSettled([enable('first'), enable('second')])
  expect(won.status).toBe('fulfilled')
  expect(lost).toMatchObject({
    reason: {
      message: expect.stringContaining('workflow first is enabled and declares /shop too'),
    },
  })
  expect(await running()).toEqual(['first 1'])
  expect(discord.shown()).toEqual({ shop: 'first' })

  await host.disable(caller, 'first')
  await enable('second')
  expect(discord.shown()).toEqual({ shop: 'second' })
})

it('enables, lists, and disables a revision from before commands without asking Discord', async () => {
  const { botId, discord, host, caller, enable } = setup()
  await storage.publishWorkflow({
    botId: botId,
    name: 'old',
    source: '',
    bundle: '',
    packages: [],
    grants,
    events: ['messageCreate'],
    intents: 0,
    route: false,
    schedules: [],
    actorId: HUMAN,
  })
  expect((await enable('old')).commands).toEqual([])
  expect((await host.list(botId)).workflows[0]?.enabled?.commands).toEqual([])
  await host.disable(caller, 'old')
  expect(discord.calls).toEqual([])
})
