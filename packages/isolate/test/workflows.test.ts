import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createGatewayCache, createSecretVault } from '@textile/bot-host'
import { manualClock } from '@textile/bot-host/testing'
import { inMemoryStorage } from '@textile/storage/testing'
import { Effect } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withRuntime } from '../src/bundle.ts'
import type { IsolateHost, ScriptExecution, ScriptOutcome } from '../src/isolate-host.ts'
import { makeIsolateHost } from '../src/isolate-host.ts'
import { makeWorkflowHost, type WorkflowEvent } from '../src/workflows.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const HUMAN = '234567890123456789'
const GUILD = '223456789012345678'
/** A member who is neither the bot nor in voice. */
const STRANGER = '456789012345678901'
const caller = { botId: BOT.id, botUser: BOT, actorId: HUMAN, via: 'agent' as const }
const GUILDS = 1
const GUILD_MEMBERS = 1 << 1
const GUILD_MODERATION = 1 << 2
const GUILD_VOICE_STATES = 1 << 7
const GUILD_PRESENCES = 1 << 8
const GUILD_MESSAGES = 1 << 9
const GUILD_MESSAGE_TYPING = 1 << 11
const MESSAGE_CONTENT = 1 << 15
const AUTO_MODERATION_EXECUTION = 1 << 21
/** Every application flag that allows a privileged intent. */
const ALL_FLAGS = 0xff000
const grants = { operations: [], families: ['message'], hosts: [] }

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))
// discord.js is bundled once per process, on the first event; under load that alone can outlast
// the waits below.
await withRuntime('')
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/**
 * Isolates that run nothing: each execution waits, in its queue like the real host's, until the
 * test finishes it, or without `holds` ends at once. They record what each run was handed.
 */
const recordingIsolates = ({ holds = true } = {}) => {
  const runs: Array<{ execution: ScriptExecution; started: boolean; finish: () => void }> = []
  const queues = new Map<string, Promise<unknown>>()
  const host: IsolateHost = {
    run: (execution) => {
      const run = { execution, started: false, finish: () => {} }
      runs.push(run)
      const current = (queues.get(execution.queue) ?? Promise.resolve()).then(() => {
        execution.signal?.throwIfAborted()
        run.started = true
        return new Promise<ScriptOutcome>((resolve) => {
          run.finish = () => resolve({ outcome: 'completed', result: null, logs: [] })
          if (!holds) run.finish()
        })
      })
      queues.set(
        execution.queue,
        current.catch(() => {}),
      )
      return current
    },
  }
  return { host, runs }
}

/** Discord's answer to the bot's REST calls, which here only read the bot's own profile. */
type Lookup = () => Effect.Effect<unknown>

const setup = async (
  isolates: IsolateHost = recordingIsolates().host,
  lookup: Lookup = () => Effect.succeed(BOT),
) => {
  const storage = await inMemoryStorage()
  cleanup.push(() => storage.close())
  const bots = {
    hold: vi.fn(async () => {}),
    follow: vi.fn(),
    updatePresence: vi.fn(),
    tokenOf: vi.fn((): string | undefined => 'private-bot-token'),
    holds: vi.fn(() => false),
  }
  const clock = manualClock()
  const host = makeWorkflowHost({
    storage,
    isolates,
    bots,
    clock,
    operations: catalog.all,
    rest: () => ({
      client: { raw: undefined as never, request: lookup },
      release: () => {},
    }),
    secrets: createSecretVault(Buffer.alloc(32, 1), storage),
    log: () => {},
  })
  cleanup.push(() => host.close())
  /** Store and enable a workflow listening for `events`, declaring `intents`. */
  const enable = async (name: string, intents: number, events = ['messageCreate']) => {
    await storage.publishWorkflow({
      botId: BOT.id,
      name,
      source: '',
      bundle: '',
      packages: [],
      grants,
      events,
      intents,
      schedules: [],
      actorId: HUMAN,
    })
    await host.enable(caller, name, undefined, ALL_FLAGS)
  }
  return { storage, bots, clock, host, enable }
}

const event = (t: string, d: Record<string, unknown>): WorkflowEvent => ({
  botId: BOT.id,
  token: 'private-bot-token',
  dispatch: { t, d },
})
const message = (content: string, extra: Record<string, unknown> = {}) =>
  event('MESSAGE_CREATE', {
    id: '900000000000000001',
    channel_id: '123456789012345678',
    guild_id: GUILD,
    author: { id: HUMAN },
    content,
    mentions: [],
    ...extra,
  })

type Runs = ReturnType<typeof recordingIsolates>['runs']

/** The content each run was handed. */
const handed = (runs: Runs) =>
  runs.map(({ execution }) => {
    const input = execution.input as { event: { d: { content?: string } } }
    return input.event.d.content
  })

/** Workflow `name`'s runs, in the order it got them. Workflows don't wait for each other. */
const runsOf = (runs: Runs, name: string) =>
  runs.filter(({ execution }) => execution.queue.startsWith(`${BOT.id}:${name}:`))

/** What each of the workflow's runs was handed. */
const dataOf = (runs: Runs, name: string) =>
  runsOf(runs, name).map(
    ({ execution }) => (execution.input as { event: { d: Record<string, unknown> } }).event.d,
  )

describe('the workflow dispatcher', () => {
  it('hands each workflow only the events and message content its own intents cover', async () => {
    const { runs, host: isolates } = recordingIsolates({ holds: false })
    const { host, enable } = await setup(isolates)
    await enable('content', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT, [
      'messageCreate',
      'messageUpdate',
    ])
    await enable('no-content', GUILDS | GUILD_MESSAGES, ['messageCreate', 'messageUpdate'])
    await enable('guilds-only', GUILDS, ['messageCreate', 'messageUpdate'])

    host.dispatch(message('secret'))
    // A mention exempts only the message that makes it, not the one it quotes.
    host.dispatch(
      message('hey bot', {
        mentions: [{ id: BOT.id }],
        referenced_message: { author: { id: HUMAN }, content: 'quoted' },
      }),
    )
    // The app always sees its own messages.
    host.dispatch({
      ...message('my edit', { author: { id: BOT.id } }),
      dispatch: {
        t: 'MESSAGE_UPDATE',
        d: message('my edit', { author: { id: BOT.id } }).dispatch.d,
      },
    })

    await vi.waitFor(() => expect(runs).toHaveLength(6))
    expect(handed(runsOf(runs, 'content'))).toEqual(['secret', 'hey bot', 'my edit'])
    expect(handed(runsOf(runs, 'no-content'))).toEqual(['', 'hey bot', 'my edit'])
    const quoted = (name: string) =>
      (dataOf(runs, name)[1]?.referenced_message as { content: string } | undefined)?.content
    expect([quoted('content'), quoted('no-content')]).toEqual(['quoted', ''])
  })

  it('hands each workflow only the cached guild state, members, and voice states its own intents would cache', async () => {
    const { runs, host: isolates } = recordingIsolates({ holds: false })
    const { host, enable } = await setup(isolates)
    const reactions = 1 << 10
    await enable('reactions', reactions, ['messageReactionRemove'])
    await enable('guilds', GUILDS | reactions, ['messageReactionRemove'])
    await enable('members', GUILDS | GUILD_MEMBERS | reactions, ['messageReactionRemove'])
    await enable('voice', GUILDS | GUILD_VOICE_STATES | reactions, ['messageReactionRemove'])
    await enable('voice-only', GUILD_VOICE_STATES | reactions, ['messageReactionRemove'])
    const channel = '123456789012345678'
    const lounge = '133456789012345678'
    const cache = createGatewayCache()
    cache.apply(BOT.id, 0, 'GUILD_CREATE', {
      id: GUILD,
      name: 'Textile',
      roles: [{ id: GUILD, name: '@everyone', permissions: '0' }],
      channels: [
        { id: channel, type: 0, name: 'general' },
        { id: lounge, type: 2, name: 'lounge' },
      ],
      members: [{ user: BOT, roles: [] }],
      // The human is in voice; the bot is not.
      voice_states: [{ user_id: HUMAN, channel_id: lounge, session_id: 'session' }],
    })
    cache.apply(BOT.id, 0, 'GUILD_MEMBER_ADD', { guild_id: GUILD, user: { id: HUMAN }, roles: [] })
    // A human removes their reaction, then the bot its own.
    for (const userId of [HUMAN, BOT.id]) {
      const removed = {
        guild_id: GUILD,
        channel_id: channel,
        message_id: '900000000000000001',
        user_id: userId,
        emoji: { id: null, name: '👍' },
      }
      const slice = cache.apply(BOT.id, 0, 'MESSAGE_REACTION_REMOVE', removed)
      host.dispatch({ ...event('MESSAGE_REACTION_REMOVE', removed), ...(slice && { slice }) })
    }

    await vi.waitFor(() => expect(runs).toHaveLength(10))
    const parts = (name: string) =>
      runsOf(runs, name).map(({ execution }) =>
        Object.keys((execution.input as { slice?: object }).slice ?? {}).sort(),
      )
    expect([
      parts('reactions'),
      parts('guilds'),
      parts('members'),
      parts('voice'),
      parts('voice-only'),
    ]).toEqual([
      [['channelType'], ['channelType']],
      [
        ['channel', 'channelType', 'guild', 'me'],
        ['channel', 'channelType', 'guild', 'me'],
      ],
      [
        ['channel', 'channelType', 'guild', 'me', 'member'],
        ['channel', 'channelType', 'guild', 'me', 'member'],
      ],
      [
        ['channel', 'channelType', 'guild', 'me', 'voiceChannel', 'voiceState'],
        ['channel', 'channelType', 'guild', 'me'],
      ],
      [['channelType', 'voiceState'], ['channelType']],
    ])
  })

  it("hands a deleted message's cached content only to workflows with MessageContent", async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('content', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT, ['messageDelete'])
    await enable('no-content', GUILDS | GUILD_MESSAGES, ['messageDelete'])
    const cached = {
      id: '900000000000000001',
      channel_id: '123456789012345678',
      guild_id: GUILD,
      author: { id: HUMAN },
      content: 'secret',
      mentions: [],
    }

    host.dispatch({
      ...event('MESSAGE_DELETE', { id: cached.id, channel_id: cached.channel_id, guild_id: GUILD }),
      slice: { message: cached },
    })

    await vi.waitFor(() => expect(runs).toHaveLength(2))
    const slicedContent = (name: string) =>
      runsOf(runs, name).map(
        ({ execution }) =>
          (execution.input as { slice: { message: { content: string } } }).slice.message.content,
      )
    expect([slicedContent('content'), slicedContent('no-content')]).toEqual([['secret'], ['']])
  })

  it('hands voice states and typing to workflows that declare their intents, but never its own typing', async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('typing', GUILDS | GUILD_MESSAGE_TYPING, ['typingStart'])
    await enable('voice', GUILDS | GUILD_VOICE_STATES, ['voiceStateUpdate'])
    await enable('undeclared', GUILDS, ['voiceStateUpdate', 'typingStart'])

    const typing = (userId: string) =>
      event('TYPING_START', { channel_id: '123456789012345678', guild_id: GUILD, user_id: userId })
    host.dispatch(typing(BOT.id))
    host.dispatch(typing(HUMAN))
    host.dispatch(
      event('VOICE_STATE_UPDATE', {
        channel_id: '123456789012345679',
        guild_id: GUILD,
        user_id: HUMAN,
      }),
    )

    await vi.waitFor(() => expect(runs).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(
      runs.map(({ execution }) => {
        const { t, d } = (execution.input as { event: { t: string; d: { user_id: string } } }).event
        return [t, d.user_id]
      }),
    ).toEqual([
      ['TYPING_START', HUMAN],
      ['VOICE_STATE_UPDATE', HUMAN],
    ])
  })

  it("hands each dispatch to workflows that hear any of its events under their intents, but not the bot's own actions", async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('roles', GUILDS, ['roleDelete'])
    await enable('outages', GUILDS, ['guildUnavailable'])
    await enable('audit', GUILD_MODERATION, ['guildAuditLogEntryCreate'])
    await enable('undeclared', 0, ['roleDelete', 'guildUnavailable', 'guildAuditLogEntryCreate'])

    const entry = (userId: string) =>
      event('GUILD_AUDIT_LOG_ENTRY_CREATE', { guild_id: GUILD, id: '1', user_id: userId })
    host.dispatch(event('GUILD_ROLE_DELETE', { guild_id: GUILD, role_id: '523456789012345678' }))
    host.dispatch(event('GUILD_DELETE', { id: GUILD, unavailable: true }))
    // Answering its own audit log entries, as by undoing a change, would loop.
    host.dispatch(entry(BOT.id))
    host.dispatch(entry(HUMAN))

    await vi.waitFor(() => expect(runs).toHaveLength(3))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // A guild's own dispatches queue with the rest of its events.
    expect(
      runs.map(({ execution }) => [
        execution.queue,
        (execution.input as { event: { t: string } }).event.t,
      ]),
    ).toEqual([
      [`${BOT.id}:roles:${GUILD}`, 'GUILD_ROLE_DELETE'],
      [`${BOT.id}:outages:${GUILD}`, 'GUILD_DELETE'],
      [`${BOT.id}:audit:${GUILD}`, 'GUILD_AUDIT_LOG_ENTRY_CREATE'],
    ])
  })

  it("shows a new guild's voice states, presences, and members, and AutoMod's matched content, only under their intents", async () => {
    const { runs, host: isolates } = recordingIsolates({ holds: false })
    const { host, enable } = await setup(isolates)
    const events = ['guildCreate', 'autoModerationActionExecution']
    const both = GUILDS | AUTO_MODERATION_EXECUTION
    await enable('full', both | GUILD_VOICE_STATES | GUILD_PRESENCES | MESSAGE_CONTENT, events)
    await enable('bare', both, events)

    const member = (id: string) => ({ user: { id } })
    host.dispatch(
      event('GUILD_CREATE', {
        id: GUILD,
        voice_states: [{ user_id: HUMAN }],
        presences: [{ user: { id: HUMAN } }],
        members: [member(BOT.id), member(HUMAN), member(STRANGER)],
      }),
    )
    host.dispatch(
      event('AUTO_MODERATION_ACTION_EXECUTION', {
        guild_id: GUILD,
        user_id: HUMAN,
        content: 'blocked',
        matched_content: 'blocked',
      }),
    )

    await vi.waitFor(() => expect(runs).toHaveLength(4))
    // Without GuildPresences, the bot and who was in voice, even with voice states hidden.
    expect(dataOf(runs, 'bare')).toEqual([
      expect.objectContaining({
        voice_states: [],
        presences: [],
        members: [member(BOT.id), member(HUMAN)],
      }),
      expect.objectContaining({ content: '', matched_content: '' }),
    ])
    expect(dataOf(runs, 'full')).toEqual([
      expect.objectContaining({
        voice_states: [{ user_id: HUMAN }],
        presences: [expect.anything()],
        members: [member(BOT.id), member(HUMAN), member(STRANGER)],
      }),
      expect.objectContaining({ content: 'blocked', matched_content: 'blocked' }),
    ])
  })

  it('shows other members joining and leaving a thread only under GuildMembers, and their presences only under GuildPresences', async () => {
    const { runs, host: isolates } = recordingIsolates({ holds: false })
    const { host, enable } = await setup(isolates)
    await enable('bare', GUILDS, ['threadMembersUpdate'])
    await enable('members', GUILDS | GUILD_MEMBERS, ['threadMembersUpdate'])

    const joined = (userId: string) => ({
      id: '1',
      user_id: userId,
      presence: { status: 'online' },
    })
    const update = (added: ReadonlyArray<string>, removed: ReadonlyArray<string> = []) =>
      event('THREAD_MEMBERS_UPDATE', {
        id: '1',
        guild_id: GUILD,
        member_count: 2,
        added_members: added.map(joined),
        removed_member_ids: removed,
      })
    host.dispatch(update([HUMAN]))
    host.dispatch(update([BOT.id, HUMAN], [STRANGER]))

    await vi.waitFor(() => expect(runs).toHaveLength(3))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const shown = (name: string) =>
      dataOf(runs, name).map((d) => [
        (d.added_members as ReadonlyArray<{ user_id: string; presence: unknown }>).map(
          ({ user_id, presence }) => [user_id, presence],
        ),
        d.removed_member_ids,
      ])
    expect(shown('bare')).toEqual([[[[BOT.id, null]], []]])
    expect(shown('members')).toEqual([
      [[[HUMAN, null]], []],
      [
        [
          [BOT.id, null],
          [HUMAN, null],
        ],
        [STRANGER],
      ],
    ])
  })

  it('signs a userUpdate in as the bot was before it, even when its first lookup already reads the update', async () => {
    const { runs, host: isolates } = recordingIsolates({ holds: false })
    const { host, enable } = await setup(isolates)
    await enable('profile', 0, ['userUpdate'])
    const renamed = { ...BOT, username: 'renamed' }

    // The cold host's lookup of the bot's profile would return BOT, the update itself.
    host.dispatch(event('USER_UPDATE', BOT))
    host.dispatch(event('USER_UPDATE', renamed))
    host.dispatch(event('USER_UPDATE', BOT))

    await vi.waitFor(() => expect(runs).toHaveLength(3))
    expect(runs.map(({ execution }) => execution.botUser)).toEqual([{ id: BOT.id }, BOT, renamed])
  })

  it("runs each workflow's guild events in order, never waiting on another workflow", async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('a', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)
    await enable('b', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)

    host.dispatch(message('first'))
    host.dispatch(message('second'))

    // Each workflow is on the first message.
    await vi.waitFor(() => expect(runs.filter((run) => run.started)).toHaveLength(2))
    expect(handed(runs)).toEqual(['first', 'first'])
    runsOf(runs, 'a')[0]?.finish()
    await vi.waitFor(() => expect(handed(runsOf(runs, 'a'))).toEqual(['first', 'second']))
    expect(handed(runsOf(runs, 'b'))).toEqual(['first'])
  })

  it('runs an event that waited through an update on the revision enabled by then, and lets the one before it finish', async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('shop', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)
    host.dispatch(message('first'))
    host.dispatch(message('second'))
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    // The next revision no longer sees message content.
    await enable('shop', GUILDS | GUILD_MESSAGES)
    expect(runs[0]?.execution.signal?.aborted).toBe(false)
    runs[0]?.finish()

    await vi.waitFor(() => expect(handed(runs)).toEqual(['first', '']))
    // Disabling still stops it, whichever revision it began on.
    await host.disable(caller, 'shop')
    expect(runs[1]?.execution.signal?.aborted).toBe(true)
  })

  it('drops an event that waited when the revision enabled by its turn no longer listens for it', async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('shop', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)
    host.dispatch(message('first'))
    host.dispatch(message('second'))
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    await enable('shop', GUILDS, ['guildUpdate'])
    runs[0]?.finish()
    host.dispatch(event('GUILD_UPDATE', { id: GUILD }))

    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect(runs[1]?.execution.input).toMatchObject({ event: { t: 'GUILD_UPDATE' } })
  })

  /** An interaction of `type`: 2 a command, 3 a component, 5 a modal submit. */
  const interaction = (id: string, type: number, where: Record<string, unknown> = {}) =>
    event('INTERACTION_CREATE', {
      id,
      type,
      application_id: BOT.id,
      token: `token-${id}`,
      ...where,
    })
  const inGuild = { guild_id: GUILD, member: { user: { id: HUMAN } } }
  type Run = ReturnType<typeof recordingIsolates>['runs'][number]
  /** An interaction run's ID, or `message` for a message's run. */
  const idOf = (run: Run) => {
    const { t, d } = (run.execution.input as { event: { t: string; d: { id: string } } }).event
    return t === 'MESSAGE_CREATE' ? 'message' : d.id
  }

  it("runs a guild's clicks and modal submits one after the other, never behind its events, and commands at once", async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('shop', GUILDS | GUILD_MESSAGES, ['messageCreate', 'interactionCreate'])

    host.dispatch(message('slow'))
    host.dispatch(interaction('1', 3, inGuild))
    // A double click on the same button.
    host.dispatch(interaction('2', 3, inGuild))
    host.dispatch(interaction('3', 5, inGuild))
    host.dispatch(interaction('4', 2, inGuild))
    // A user install's click in a DM queues by its user, apart from the guild's.
    host.dispatch(interaction('5', 3, { user: { id: HUMAN } }))

    const started = () => runs.filter((run) => run.started).map(idOf)
    const finish = (id: string) => runs.find((run) => idOf(run) === id)?.finish()
    await vi.waitFor(() => expect(started().sort()).toEqual(['1', '4', '5', 'message']))

    // The message is still running throughout.
    finish('1')
    await vi.waitFor(() => expect(started()).toHaveLength(5))
    expect(started().at(-1)).toBe('2')
    finish('2')
    await vi.waitFor(() => expect(started()).toHaveLength(6))
    expect(started().at(-1)).toBe('3')
    // Every interaction takes a slot set aside for them.
    expect(runs.filter((run) => !run.execution.urgent).map(idOf)).toEqual(['message'])
  })

  it("runs an interaction without waiting for another workflow to compile, counting its admission from the shard's receipt", async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { storage, clock, host, enable } = await setup(isolates)
    const load = storage.loadWorkflowRevision
    let compiled = () => {}
    const shopCompiled = new Promise<void>((resolve) => {
      compiled = resolve
    })
    // Enabling reads a revision without a number; compiling reads it by number.
    vi.spyOn(storage, 'loadWorkflowRevision').mockImplementation(async (botId, name, revision) => {
      if (revision !== undefined && name === 'slow') return new Promise<never>(() => {})
      if (revision !== undefined && name === 'shop') await shopCompiled
      return load(botId, name, revision)
    })
    // Both hear the click; only the shop is ready.
    await enable('slow', GUILDS | GUILD_MESSAGES, ['messageCreate', 'interactionCreate'])
    await enable('shop', GUILDS, ['interactionCreate'])

    host.dispatch(message('compiling'))
    // Another host's shard received it 300 ms before it arrived here.
    host.dispatch({ ...interaction('1', 3, inGuild), receivedAt: clock.date() - 300 })
    clock.advance(1_500)
    compiled()

    await vi.waitFor(() => expect(runs.map(idOf)).toEqual(['1']))
    expect(runs[0]?.execution.queue).toBe(`${BOT.id}:shop:interactions:${GUILD}`)
    // Of the two seconds it may wait to start, forwarding and compiling have used 1.8.
    expect(runs[0]?.execution.admitWithinMs).toBe(200)
  })

  it("prepares a workflow's clicks apart from its events, so a stalled profile lookup holds up only the event", async () => {
    const { runs, host: isolates } = recordingIsolates()
    let lookups = 0
    // The first lookup of the bot's profile never answers.
    const { host, enable } = await setup(isolates, () =>
      lookups++ === 0 ? Effect.never : Effect.succeed(BOT),
    )
    await enable('shop', GUILDS | GUILD_MESSAGES, ['messageCreate', 'interactionCreate'])

    host.dispatch(message('stalled'))
    // A profile update brings the profile the click can sign in with.
    host.dispatch(event('USER_UPDATE', BOT))
    host.dispatch(interaction('1', 3, inGuild))

    await vi.waitFor(() => expect(runs.map(idOf)).toEqual(['1']))
  })

  it('retries a failed compile once, however many queues were waiting on it', async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { storage, host, enable } = await setup(isolates)
    const load = storage.loadWorkflowRevision
    let fail = () => {}
    const failing = new Promise<never>((_, reject) => {
      fail = () => reject(new Error('connection lost'))
    })
    // Enabling reads a revision without a number; compiling reads it by number.
    const compiles = vi
      .spyOn(storage, 'loadWorkflowRevision')
      .mockImplementation(async (botId, name, revision) =>
        revision !== undefined && compiles.mock.calls.length <= 2
          ? failing
          : load(botId, name, revision),
      )
    await enable('shop', GUILDS | GUILD_MESSAGES, ['messageCreate', 'interactionCreate'])

    // Each waits on the compile in its own queue's line.
    host.dispatch(message('first'))
    host.dispatch(interaction('1', 3, inGuild))
    await new Promise((resolve) => setTimeout(resolve, 20))
    fail()
    await new Promise((resolve) => setTimeout(resolve, 20))

    // The enable's read, the failed compile, and one retry.
    expect(compiles).toHaveBeenCalledTimes(3)
    expect(runs).toEqual([])
  })

  it('stops the queued and running events of a workflow once it is disabled', async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { host, enable } = await setup(isolates)
    await enable('slow', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)

    host.dispatch(message('first'))
    host.dispatch(message('second'))
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    // An unrelated change in between must not orphan the signal the run carries.
    await enable('other', GUILDS)
    await host.disable(caller, 'slow')
    // Enabled again before the first ends, it takes new events only.
    await host.enable(caller, 'slow', undefined, ALL_FLAGS)

    expect(runs[0]?.execution.signal?.aborted).toBe(true)
    runs[0]?.finish()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runs).toHaveLength(1)
  })

  it('follows a change made elsewhere once storage says so, holding the bot without writing', async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { storage, bots, host, enable } = await setup(isolates)
    await enable('first', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)
    host.dispatch(message('before'))
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    // Another server, such as central on Cloudflare, enables a second workflow and disables the
    // first, in storage alone.
    await storage.publishWorkflow({
      botId: BOT.id,
      name: 'second',
      source: '',
      bundle: '',
      packages: [],
      grants,
      events: ['messageCreate'],
      intents: GUILDS | GUILD_MESSAGES,
      schedules: [],
      actorId: HUMAN,
    })
    await storage.setEnabledRevision(BOT.id, 'second', 1, HUMAN, new Date())
    await storage.setEnabledRevision(BOT.id, 'first', null, HUMAN, new Date())
    bots.hold.mockClear()
    await host.reload(BOT.id)

    // The first's queued and running events stop, and new ones reach only the second.
    expect(runs[0]?.execution.signal?.aborted).toBe(true)
    host.dispatch(message('after'))
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect(runs[1]?.execution.signal?.aborted).toBe(false)
    // Each workflow's events queue on their own line, so another line is another workflow.
    expect(runs[1]?.execution.queue).not.toBe(runs[0]?.execution.queue)
    expect(bots.follow).toHaveBeenLastCalledWith(BOT.id, GUILDS | GUILD_MESSAGES)
    expect(bots.hold).not.toHaveBeenCalled()

    // With every workflow disabled elsewhere, it no longer holds the bot.
    await storage.setEnabledRevision(BOT.id, 'second', null, HUMAN, new Date())
    await host.reload()
    expect(bots.follow).toHaveBeenLastCalledWith(BOT.id, undefined)
  })

  it("follows a change to a bot it hasn't run without downloading its bundles", async () => {
    const { storage, bots, host } = await setup()
    // Another server enables a workflow, in storage alone, for a bot this host never ran.
    await storage.publishWorkflow({
      botId: BOT.id,
      name: 'elsewhere',
      source: '',
      bundle: '',
      packages: [],
      grants,
      events: ['messageCreate'],
      intents: GUILDS,
      schedules: [],
      actorId: HUMAN,
    })
    await storage.setEnabledRevision(BOT.id, 'elsewhere', 1, HUMAN, new Date())
    const bundles = vi.spyOn(storage, 'loadWorkflowRevision')

    await host.reload(BOT.id)
    await host.reload()

    expect(bots.follow).toHaveBeenLastCalledWith(BOT.id, GUILDS)
    expect(bundles).not.toHaveBeenCalled()
  })

  it('stops every run when the read after a change fails', async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { storage, host, enable } = await setup(isolates)
    await enable('slow', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)
    host.dispatch(message('first'))
    host.dispatch(message('second'))
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    vi.spyOn(storage, 'enabledRevisions').mockRejectedValueOnce(new Error('connection lost'))
    await expect(host.disable(caller, 'slow')).rejects.toThrow('connection lost')

    expect(runs[0]?.execution.signal?.aborted).toBe(true)
    runs[0]?.finish()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runs).toHaveLength(1)
  })

  it('refuses to enable a workflow that was replaced under its name while it was being checked', async () => {
    const { storage, host } = await setup()
    const publish = () =>
      storage.publishWorkflow({
        botId: BOT.id,
        name: 'swap',
        source: '',
        grants,
        events: ['messageCreate'],
        intents: GUILD_MESSAGES,
        actorId: HUMAN,
      })
    await publish()
    const load = storage.loadWorkflowRevision
    vi.spyOn(storage, 'loadWorkflowRevision').mockImplementationOnce(async (...args) => {
      const checked = await load(...args)
      await storage.deleteWorkflow(BOT.id, 'swap', HUMAN)
      await publish()
      return checked
    })

    await expect(host.enable(caller, 'swap', undefined, ALL_FLAGS)).rejects.toThrow(
      'deleted or replaced',
    )
    expect(await storage.enabledRevisions(BOT.id)).toEqual([])
  })

  it("never runs a re-created workflow's code under the grants listed for the one it replaced", async () => {
    const { runs, host: isolates } = recordingIsolates()
    const { storage, host, enable } = await setup(isolates)
    const load = storage.loadWorkflowRevision
    const read = vi.spyOn(storage, 'loadWorkflowRevision')
    // Enabling reads the revision once before the dispatcher lists it and reads its bundle.
    read.mockImplementationOnce(load).mockImplementationOnce(async (...args) => {
      // Deleted and published again under the same name, between the listing and this read.
      await storage.deleteWorkflow(BOT.id, 'swap', HUMAN)
      await storage.publishWorkflow({
        botId: BOT.id,
        name: 'swap',
        source: '',
        bundle: '',
        packages: [],
        grants: { operations: [], families: ['guild'], hosts: [] },
        events: ['messageCreate'],
        intents: GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT,
        schedules: [],
        actorId: HUMAN,
      })
      await storage.setEnabledRevision(BOT.id, 'swap', 1, HUMAN, new Date())
      return load(...args)
    })
    await enable('swap', GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)

    host.dispatch(message('first'))
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    await read.mock.results[1]?.value
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runs).toHaveLength(0)
  })

  it('holds only the bots this host owns at startup, when bot hosts share a database', async () => {
    const { storage, bots, host } = await setup()
    const other = '456789012345678901'
    for (const botId of [BOT.id, other]) {
      await storage.publishWorkflow({
        botId,
        name: 'ping',
        source: '',
        bundle: '',
        packages: [],
        grants,
        events: ['messageCreate'],
        intents: GUILDS,
        schedules: [],
        actorId: HUMAN,
      })
      await storage.setEnabledRevision(botId, 'ping', 1, HUMAN, new Date())
    }

    await host.restore((botId) => botId === BOT.id)

    expect(bots.hold.mock.calls).toEqual([[BOT.id, GUILDS]])
  })

  it('refuses to publish a client that declares intent bits Discord does not define', async () => {
    const { host } = await setup(makeIsolateHost())

    await expect(
      host.publish(caller, {
        name: 'odd',
        source: `import { Client } from 'discord.js'
          const client = new Client({ intents: 131072 })
          client.on('messageCreate', () => {})`,
        grants,
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('intent bits') })
  })

  it("refuses to publish a client that listens only for a name on Object's prototype", async () => {
    const { host } = await setup(makeIsolateHost())

    await expect(
      host.publish(caller, {
        name: 'odd',
        source: `import { Client } from 'discord.js'
          const client = new Client({ intents: 0 })
          client.on('constructor', () => {})`,
        grants,
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("can't listen for constructor") })
  })
})

describe('workflow routes', () => {
  it('answer 503 while an enabled route’s bot is offline, and 404 for any other route', async () => {
    const { bots, host, storage, enable } = await setup()
    // No running session: Discord has the bot offline.
    bots.tokenOf.mockReturnValue(undefined)
    const request = { method: 'POST', url: 'https://relay.test/', headers: [], body: '' }
    const serve = (name: string) => host.serve(BOT.id, name, request, new AbortController().signal)
    await enable('listener', GUILDS)
    await storage.publishWorkflow({
      botId: BOT.id,
      name: 'hook',
      source: '',
      grants,
      events: [],
      intents: 0,
      route: true,
      actorId: HUMAN,
    })
    await host.enable(caller, 'hook', undefined, ALL_FLAGS)

    // Not held here: refused before storage, whatever the name.
    expect((await serve('hook')).status).toBe(404)

    bots.holds.mockReturnValue(true)
    const offline = await serve('hook')
    expect(offline.status).toBe(503)
    expect(offline.headers.get('retry-after')).toBe('1')
    expect((await serve('listener')).status).toBe(404)

    await host.disable(caller, 'hook')
    expect((await serve('hook')).status).toBe(404)
  })
})

it('declares the features of the revision that runs, before it ever ran and after a rollback', async () => {
  const { storage, host } = await setup(makeIsolateHost())
  const publish = (declaring: string) =>
    host.publish(caller, {
      name: 'welcome',
      grants,
      source: `
        import { Client } from 'discord.js'
        import { defineSettings } from 'textile'
        const client = new Client({ intents: [] })
        client.on('interactionCreate', () => {})
        ${declaring}
      `,
    })
  const declared = async () => (await storage.declaredSettings(BOT.id))[0]?.features
  await publish(`defineSettings({ name: 'greet', description: 'Greet people', settings: {
    text: { type: 'string', maxLength: 500, default: 'Hi', description: 'What to say' },
    // Only a default the setting can hold is shown.
    after: { type: 'integer', default: 'soon', description: 'Minutes to wait' },
  } })`)
  await publish('')
  expect(await declared()).toBeUndefined()

  await host.enable(caller, 'welcome', 1, ALL_FLAGS)
  const greet = {
    name: 'greet',
    description: 'Greet people',
    settings: {
      text: {
        type: 'string',
        list: false,
        maxLength: 500,
        default: 'Hi',
        description: 'What to say',
      },
      after: { type: 'integer', list: false, description: 'Minutes to wait' },
    },
  }
  expect(await declared()).toEqual([greet])

  await host.enable(caller, 'welcome', 2, ALL_FLAGS)
  expect(await declared()).toBeUndefined()
  await host.enable(caller, 'welcome', 1, ALL_FLAGS)
  expect(await declared()).toEqual([greet])
  await host.disable(caller, 'welcome')
  expect(await declared()).toBeUndefined()
})
