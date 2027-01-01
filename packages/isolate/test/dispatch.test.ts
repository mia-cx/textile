import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createSecretVault } from '@textile/bot-host'
import { manualClock } from '@textile/bot-host/testing'
import type { Storage } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { Effect } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type DeployedRevision,
  type Dispatch,
  type DispatchedRun,
  type DispatchedScript,
  type RetiredWorkers,
  RevisionReplaced,
} from '../src/dispatch.ts'
import { makeWorkflowHost, type WorkflowEvent } from '../src/workflows.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const HUMAN = '234567890123456789'
const GUILD = '223456789012345678'
const caller = { botId: BOT.id, botUser: BOT, actorId: HUMAN, via: 'agent' as const }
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

/**
 * The dispatch Worker, as a bot host sees it: each post waits until the test finishes it. Each
 * upload records which revision storage ran as it began. Uploads and retirements fail while
 * `failing` says why.
 */
const recordingDispatch = (storage: Storage) => {
  const posted: Array<{ run: DispatchedRun; finish: () => void; fail: (e: Error) => void }> = []
  const deployed: Array<DeployedRevision & { readonly running: number | undefined }> = []
  const retired: RetiredWorkers[] = []
  const scripts: DispatchedScript[] = []
  const failing: { upload?: string; slow?: true; retire?: string; route?: string } = {}
  const dispatch: Dispatch = {
    run: (run) =>
      new Promise<void>((finish, fail) => {
        posted.push({ run, finish, fail })
      }),
    deploy: async (revision, signal) => {
      const enabled = (await storage.enabledRevisions(revision.botId)).find(
        ({ name }) => name === revision.name,
      )
      deployed.push({ ...revision, running: enabled?.revision })
      if (failing.slow) {
        await new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason))
        })
      }
      if (failing.upload !== undefined) {
        throw new Error(`The dispatch Worker answered 502: ${failing.upload}`)
      }
    },
    retire: async (workers) => {
      if (failing.retire !== undefined) {
        throw new Error(`The dispatch Worker answered 502: ${failing.retire}`)
      }
      retired.push(workers)
    },
    query: () => Promise.reject(new Error('No database here.')),
    route: async ({ name, request }) => {
      if (failing.route !== undefined) throw new Error(failing.route)
      return new Response(`${name} answered ${request.method}`, { status: 201 })
    },
    // Every probe there finds a listener for messages, and, as before commands, says nothing of them.
    script: async (script) => {
      scripts.push(script)
      const result = {
        events: ['messageCreate'],
        intents: GUILD_MESSAGES,
        route: false,
        schedules: [],
        settings: [],
      }
      return { outcome: { outcome: 'completed', result, logs: [] }, denied: [] }
    },
  }
  return { dispatch, posted, deployed, retired, scripts, failing }
}

const setup = async () => {
  const storage = await inMemoryStorage()
  cleanup.push(() => storage.close())
  const { dispatch, posted, deployed, retired, scripts, failing } = recordingDispatch(storage)
  const logged: string[] = []
  const clock = manualClock(0.5, Date.parse('2026-11-02T09:00:30Z'))
  const host = makeWorkflowHost({
    storage,
    bots: {
      hold: vi.fn(async () => {}),
      follow: () => {},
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
    log: (line) => logged.push(line),
  })
  cleanup.push(() => host.close())
  const publish = () =>
    storage.publishWorkflow({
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
  await publish()
  const revision = await host.enable(caller, 'listener', undefined, ALL_FLAGS)
  return {
    ...{ storage, clock, host, posted, deployed, retired, scripts, failing, logged },
    ...{ revision, publish },
  }
}

/** The revision of `listener` storage runs. */
const running = async (storage: Storage) =>
  (await storage.enabledRevisions(BOT.id)).map(({ revision }) => revision)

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
        grants: { operations: [], families: [], hosts: [], agents: [] },
        timeoutMs: expect.any(Number),
      },
    ])
  })

  it('has a revision uploaded before it enables it, ahead of its first event', async () => {
    const { deployed, revision } = await setup()

    expect(deployed).toEqual([
      {
        botId: BOT.id,
        workflowId: revision.workflowId,
        name: 'listener',
        revision: revision.revision,
        running: undefined,
      },
    ])
  })

  it('keeps the enabled revision running when the next one fails to upload, and says so', async () => {
    const { storage, host, failing, retired, publish } = await setup()
    await publish()
    failing.upload = 'Uploading wf-1 failed with HTTP 400: Script startup exceeded CPU limit.'

    const enabling = host.enable(caller, 'listener', 2, ALL_FLAGS)

    await expect(enabling).rejects.toMatchObject({
      message: expect.stringContaining('Script startup exceeded CPU limit.'),
      issues: [
        'Revision 1 stays enabled and running. Enable revision 2 again to retry the upload.',
      ],
    })
    expect(await running(storage)).toEqual([1])
    expect(retired).toEqual([])
  })

  it('gives an upload up once enabling took too long, and keeps the enabled revision running', async () => {
    const { storage, host, failing, publish } = await setup()
    await publish()
    failing.slow = true
    const { timeout } = AbortSignal
    // What is left of the 80 seconds ends at once; no other wait here is as long.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms > 60_000 ? 50 : ms))
    cleanup.push(() => vi.restoreAllMocks())

    await expect(host.enable(caller, 'listener', 2, ALL_FLAGS)).rejects.toThrow(
      'its user Worker did not upload. It took longer than 80 seconds, so Textile stopped there.',
    )
    expect(await running(storage)).toEqual([1])
  })

  it('rolls back to an earlier revision by uploading it before switching, then retires the one it replaced', async () => {
    const { storage, host, deployed, retired, revision: first, publish } = await setup()
    await publish()
    await host.enable(caller, 'listener', 2, ALL_FLAGS)

    await host.enable(caller, 'listener', 1, ALL_FLAGS)

    // Each upload began while the revision before it still ran.
    expect(deployed.map((upload) => [upload.revision, upload.running])).toEqual([
      [1, undefined],
      [2, 1],
      [1, 2],
    ])
    expect(await running(storage)).toEqual([1])
    const { workflowId } = first
    expect(retired).toEqual([
      { botId: BOT.id, workflowId, revision: 1 },
      { botId: BOT.id, workflowId, revision: 2 },
    ])
  })

  it('retires every user Worker of a workflow as it is disabled or deleted', async () => {
    const { host, retired, revision } = await setup()

    await host.disable(caller, 'listener')
    await host.enable(caller, 'listener', undefined, ALL_FLAGS)
    await host.delete(caller, 'listener')

    const workers = { botId: BOT.id, workflowId: revision.workflowId }
    expect(retired).toEqual([workers, workers])
  })

  it('disables a workflow whose user Workers fail to be deleted, and logs it for the hourly sweep', async () => {
    const { storage, host, failing, logged } = await setup()
    failing.retire = 'Deleting failed with HTTP 500: Internal error'

    await host.disable(caller, 'listener')

    expect(await running(storage)).toEqual([])
    expect(logged).toContainEqual(expect.stringContaining('Deleting failed with HTTP 500'))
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

  it('runs an event once, though it arrives again, as after a lost answer or a replay', async () => {
    const { host, posted } = await setup()

    host.dispatch({ ...message('first'), id: 'session:7' })
    host.dispatch({ ...message('first'), id: 'session:7' })
    host.dispatch({ ...message('second'), id: 'session:8' })

    // They run in order, so a repeat would be posted before the second.
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    posted[0]?.finish()
    await vi.waitFor(() => expect(posted).toHaveLength(2))
    expect(carried(posted)).toEqual(['first', 'second'])
  })

  it('posts an event again for the revision enabled elsewhere when the dispatch Worker runs that one', async () => {
    const { storage, host, posted, publish } = await setup()
    host.dispatch(message('hello'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))

    // Central enables revision 2 in storage, and this host hasn't heard of it yet.
    await publish()
    await storage.setEnabledRevision(BOT.id, 'listener', 2, HUMAN, new Date())
    posted[0]?.fail(new RevisionReplaced('Revision 2 runs.'))

    await vi.waitFor(() => expect(posted).toHaveLength(2))
    expect(posted.map(({ run }) => run.revision)).toEqual([1, 2])
    expect(carried(posted)).toEqual(['hello', 'hello'])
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

  it('passes a route request to the dispatch Worker, and answers 503 while that is unreachable', async () => {
    const { host, failing } = await setup()
    const request = { method: 'POST', url: 'https://relay.test/', headers: [], body: '' }
    const serve = () => host.serve(BOT.id, 'listener', request, new AbortController().signal)

    const answered = await serve()
    failing.route = 'connection refused'
    const refused = await serve()

    expect(answered.status).toBe(201)
    expect(await answered.text()).toBe('listener answered POST')
    expect(refused.status).toBe(503)
    expect(refused.headers.get('retry-after')).toBe('1')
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
