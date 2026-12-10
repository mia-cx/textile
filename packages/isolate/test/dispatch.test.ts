import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createSecretVault } from '@textile/bot-host'
import { manualClock } from '@textile/bot-host/testing'
import { inMemoryStorage } from '@textile/storage/testing'
import { Effect } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  Dispatch,
  DispatchedRevision,
  DispatchedRun,
  DispatchedScript,
} from '../src/dispatch.ts'
import type { IsolateHost } from '../src/isolate-host.ts'
import { makeWorkflowHost, type WorkflowEvent } from '../src/workflows.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const HUMAN = '234567890123456789'
const GUILD = '223456789012345678'
const caller = { botId: BOT.id, botUser: BOT, actorId: HUMAN }
const GUILD_MESSAGES = 1 << 9
const MESSAGE_CONTENT = 1 << 15
const MINUTE = 60_000
/** Every application flag that allows a privileged intent. */
const ALL_FLAGS = 0xff000

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/** Nothing runs here once runs go to the dispatch Worker. */
const noIsolates: IsolateHost = {
  run: () => Promise.reject(new Error('A run reached this host’s workerd.')),
}

/** The dispatch Worker, as a bot host sees it: each post waits until the test finishes it. */
const recordingDispatch = () => {
  const posted: Array<{ run: DispatchedRun; finish: () => void; fail: (e: Error) => void }> = []
  const deployed: DispatchedRevision[] = []
  const scripts: DispatchedScript[] = []
  const dispatch: Dispatch = {
    run: (run) =>
      new Promise<void>((finish, fail) => {
        posted.push({ run, finish, fail })
      }),
    deploy: async (revision) => {
      deployed.push(revision)
    },
    query: () => Promise.reject(new Error('No database here.')),
    // Every probe there finds a listener for messages.
    script: async (script) => {
      scripts.push(script)
      const result = {
        events: ['messageCreate'],
        intents: GUILD_MESSAGES,
        route: false,
        schedules: [],
      }
      return { outcome: { outcome: 'completed', result, logs: [] }, denied: [] }
    },
  }
  return { dispatch, posted, deployed, scripts }
}

const setup = async () => {
  const storage = await inMemoryStorage()
  cleanup.push(() => storage.close())
  const { dispatch, posted, deployed, scripts } = recordingDispatch()
  const clock = manualClock(0.5, Date.parse('2026-11-02T09:00:30Z'))
  const host = makeWorkflowHost({
    storage,
    isolates: noIsolates,
    bots: {
      hold: vi.fn(async () => {}),
      updatePresence: vi.fn(),
      tokenOf: () => 'private-bot-token',
      holds: () => false,
    },
    clock,
    operations: catalog.all,
    rest: () => ({
      client: { raw: undefined as never, request: () => Effect.succeed(BOT) },
      release: () => {},
    }),
    secrets: createSecretVault(Buffer.alloc(32, 1), storage),
    dispatch,
    log: () => {},
  })
  cleanup.push(() => host.close())
  await storage.publishWorkflow({
    botId: BOT.id,
    name: 'listener',
    source: '',
    bundle: '',
    packages: [],
    grants: { operations: [], families: ['message'], hosts: [] },
    events: ['messageCreate', 'interactionCreate', 'schedule'],
    intents: GUILD_MESSAGES | MESSAGE_CONTENT,
    schedules: ['* * * * *'],
    actorId: HUMAN,
  })
  const revision = await host.enable(caller, 'listener', undefined, ALL_FLAGS)
  return { storage, clock, host, posted, deployed, scripts, revision }
}

const event = (t: string, d: Record<string, unknown>, receivedAt?: number): WorkflowEvent => ({
  botId: BOT.id,
  token: 'private-bot-token',
  dispatch: { t, d },
  ...(receivedAt === undefined ? {} : { receivedAt }),
})
const message = (content: string) =>
  event('MESSAGE_CREATE', {
    id: '900000000000000001',
    channel_id: '123456789012345678',
    guild_id: GUILD,
    author: { id: HUMAN },
    content,
    mentions: [],
  })
const slashCommand = (receivedAt?: number) =>
  event(
    'INTERACTION_CREATE',
    { id: '900000000000000002', type: 2, guild_id: GUILD, token: 'interaction-token' },
    receivedAt,
  )

/** What each post carried: the message's content, or the dispatch's name. */
const carried = (posted: ReturnType<typeof recordingDispatch>['posted']) =>
  posted.map(({ run }) => {
    if (!('event' in run.input)) return `tick ${run.input.tick.cron}`
    const { t, d } = run.input.event
    return t === 'MESSAGE_CREATE' ? String(d.content) : t
  })

describe('a bot host with the dispatch Worker', () => {
  it('probes a published workflow on the dispatch Worker, never in workerd here', async () => {
    const { host, scripts } = await setup()
    const source = `
      import { Client, Events } from 'discord.js'
      const client = new Client({ intents: [] })
      client.on(Events.MessageCreate, () => {})
    `

    const published = await host.publish(caller, {
      name: 'probed',
      source,
      grants: { operations: [], families: [], hosts: [] },
    })

    expect(published.events).toEqual(['messageCreate'])
    expect(scripts).toEqual([
      {
        kind: 'probe',
        botId: BOT.id,
        user: BOT,
        script: published.bundle,
        grants: { operations: [], families: [], hosts: [] },
        timeoutMs: expect.any(Number),
      },
    ])
  })

  it('has a revision uploaded as it enables it, ahead of its first event', async () => {
    const { deployed, revision } = await setup()

    expect(deployed).toEqual([
      { botId: BOT.id, workflowId: revision.workflowId, revision: revision.revision },
    ])
  })

  it("posts a guild's events one at a time, in order, and its interactions without waiting", async () => {
    const { host, posted, revision } = await setup()

    host.dispatch(message('first'))
    host.dispatch(message('second'))
    host.dispatch(slashCommand())

    // The second waits for the first; the command doesn't.
    await vi.waitFor(() => expect(carried(posted)).toEqual(['first', 'INTERACTION_CREATE']))
    expect(posted[0]?.run).toMatchObject({
      botId: BOT.id,
      workflowId: revision.workflowId,
      revision: revision.revision,
      user: BOT,
    })
    posted[0]?.finish()
    await vi.waitFor(() =>
      expect(carried(posted)).toEqual(['first', 'INTERACTION_CREATE', 'second']),
    )
  })

  it("posts an event with its cache slice, as the workflow's intents show it", async () => {
    const { host, posted } = await setup()
    const cached = { id: '900000000000000001', author: { id: HUMAN }, content: 'before' }

    // The workflow declares GuildMessages and MessageContent, but not Guilds or GuildMembers.
    host.dispatch({
      ...message('with slice'),
      slice: {
        guild: { id: GUILD, name: 'Textile', roles: [] },
        member: { user: { id: HUMAN }, roles: [] },
        message: cached,
      },
    })

    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]?.run.input).toEqual({
      event: message('with slice').dispatch,
      slice: { message: cached },
    })
  })

  it('records only a run it never sent, since the dispatch Worker records the rest', async () => {
    const { storage, clock, host, posted } = await setup()

    host.dispatch(message('sent'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    posted[0]?.fail(new Error('The dispatch Worker answered 502.'))
    // Discord gives up on an interaction this host can't start within two seconds of receipt.
    host.dispatch(slashCommand(clock.date() - 5_000))

    await vi.waitFor(async () =>
      expect(
        (await storage.workflowRuns(BOT.id, { since: new Date(0), limit: 10 })).map(
          ({ event, outcome }) => ({ event, outcome }),
        ),
      ).toEqual([{ event: 'INTERACTION_CREATE', outcome: 'skipped' }]),
    )
    expect(carried(posted)).toEqual(['sent'])
  })

  it('fires no schedules, which the dispatch Worker’s cron trigger fires instead', async () => {
    const { clock, host, posted } = await setup()

    await host.restore()
    // A scheduler arms its next minute only once its last sync finished, so give it each chance.
    for (const _ of [1, 2, 3]) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      clock.advance(MINUTE)
    }
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(carried(posted)).toEqual([])
  })
})
