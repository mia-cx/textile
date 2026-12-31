import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createSecretVault } from '@textile/bot-host'
import { manualClock } from '@textile/bot-host/testing'
import type { Storage } from '@textile/storage'
import { inMemoryStorage, storageServer } from '@textile/storage/testing'
import { Effect } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IsolateHost, ScriptExecution } from '../src/isolate-host.ts'
import { makeIsolateHost } from '../src/isolate-host.ts'
import { firstFiring } from '../src/schedules.ts'
import { makeWorkflowHost } from '../src/workflows.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const HUMAN = '234567890123456789'
const caller = { botId: BOT.id, botUser: BOT, actorId: HUMAN, via: 'agent' as const }
const grants = { operations: [], families: ['message'], hosts: [] }
const MINUTE = 60_000
/** A Monday, 90 seconds before 09:00 UTC. */
const START = Date.parse('2026-11-02T08:58:30.000Z')

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/**
 * One bot host's workflow host on `storage`. Unless given real ones, its isolates only record what
 * each run was handed. `nextMinute` moves its clock to the next minute and waits for that minute's
 * sync.
 */
const botHost = (
  storage: Storage,
  {
    clock = manualClock(0.5, START),
    isolates,
  }: { clock?: ReturnType<typeof manualClock>; isolates?: IsolateHost } = {},
) => {
  const runs: ScriptExecution[] = []
  const recording: IsolateHost = {
    run: async (execution) => {
      runs.push(execution)
      return { outcome: 'completed', result: null, logs: [] }
    },
  }
  let armed = 0
  let online = true
  const host = makeWorkflowHost({
    storage,
    isolates: isolates ?? recording,
    bots: {
      hold: async () => {},
      updatePresence: async () => {},
      // Only BOT is ever online here; any other bot stays offline.
      tokenOf: (botId) => (online && botId === BOT.id ? 'private-bot-token' : undefined),
      // Only routes ask; schedules go by `tokenOf`.
      holds: () => true,
    },
    clock: {
      date: clock.date,
      schedule: (callback, ms) => {
        armed += 1
        return clock.schedule(callback, ms)
      },
    },
    operations: catalog.all,
    rest: () => ({
      client: { raw: undefined as never, request: () => Effect.succeed(BOT) },
      release: () => {},
    }),
    secrets: createSecretVault(Buffer.alloc(32, 1), storage),
    log: () => {},
  })
  cleanup.push(() => host.close())
  /** The scheduler re-arms its timer once each sync finishes. */
  const synced = async (times: number) =>
    vi.waitFor(() => expect(armed).toBe(times), { interval: 1 })
  return {
    host,
    clock,
    /** Whether the bot is online, as when its stored session has resumed. */
    setOnline: (value: boolean) => {
      online = value
    },
    /** Start the host as the server does, and wait for its first sync. */
    start: async () => {
      await host.restore()
      await synced(1)
    },
    nextMinute: async () => {
      const before = armed
      clock.advance(MINUTE - (clock.date() % MINUTE))
      await synced(before + 1)
    },
    /** Each tick handed to an isolate, in order. */
    ticks: () => runs.map(({ input }) => input),
  }
}

/** Publish and enable `schedules` for the bot, as an agent's tool calls do. */
const enableSchedules = async (
  storage: Storage,
  host: ReturnType<typeof botHost>['host'],
  schedules: ReadonlyArray<string>,
) => {
  await storage.publishWorkflow({
    botId: BOT.id,
    name: 'digest',
    source: '',
    grants,
    events: ['schedule'],
    intents: 0,
    schedules,
    actorId: HUMAN,
  })
  await host.enable(caller, 'digest', undefined, 0)
}

const tick = (cron: string, at: string) => ({ tick: { cron, scheduledAt: at } })

describe('workflow schedules', () => {
  it('fire each tick once from when they are enabled, until disabled', async () => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const host = botHost(storage)
    await host.start()
    // 08:58:30, so the 08:55 tick is before the workflow ran.
    await enableSchedules(storage, host.host, ['*/5 * * * *'])

    // Through 09:10, then through 09:15 disabled.
    for (let minute = 0; minute < 12; minute += 1) await host.nextMinute()
    const fired = [
      tick('*/5 * * * *', '2026-11-02T09:00:00.000Z'),
      tick('*/5 * * * *', '2026-11-02T09:05:00.000Z'),
      tick('*/5 * * * *', '2026-11-02T09:10:00.000Z'),
    ]
    await vi.waitFor(() => expect(host.ticks()).toEqual(fired))
    await host.host.disable(caller, 'digest')
    for (let minute = 0; minute < 5; minute += 1) await host.nextMinute()

    expect(host.ticks()).toEqual(fired)
  })

  it('run a tick missed while no bot host ran them once, late, when one starts', async () => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const before = botHost(storage)
    await before.start()
    await enableSchedules(storage, before.host, ['0 * * * *', '30 9 * * *'])
    await before.nextMinute()
    await before.nextMinute()
    await vi.waitFor(() =>
      expect(before.ticks()).toEqual([tick('0 * * * *', '2026-11-02T09:00:00.000Z')]),
    )
    await before.host.close()

    // Down from 09:00:00 to 12:20: the 09:30, 10:00, 11:00, and 12:00 ticks were missed.
    const after = botHost(storage, {
      clock: manualClock(0.5, Date.parse('2026-11-02T12:20:00.000Z')),
    })
    await after.start()
    for (let minute = 0; minute < 40; minute += 1) await after.nextMinute()

    await vi.waitFor(() =>
      expect(after.ticks()).toEqual([
        tick('30 9 * * *', '2026-11-02T09:30:00.000Z'),
        tick('0 * * * *', '2026-11-02T12:00:00.000Z'),
        tick('0 * * * *', '2026-11-02T13:00:00.000Z'),
      ]),
    )
  })

  it('fire a tick that fell before the first sync or while the bot was offline, once it is online', async () => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const host = botHost(storage)
    // Enabled at 08:58:30, before the host's first sync, as when that sync fails, or before
    // startup resumes the bot's session.
    await enableSchedules(storage, host.host, ['0 9 * * *'])
    host.setOnline(false)
    host.clock.advance(150_000)
    await host.start()
    await host.nextMinute()
    host.setOnline(true)
    await host.nextMinute()

    // Offline at 09:01 and 09:02, online at 09:03.
    await vi.waitFor(() =>
      expect(host.ticks()).toEqual([tick('0 9 * * *', '2026-11-02T09:00:00.000Z')]),
    )
  })

  it('keep a tick for later when the host stops serving the bot while taking its lock', async () => {
    const memory = await inMemoryStorage()
    cleanup.push(() => memory.close())
    let losing = false
    let host: ReturnType<typeof botHost> | undefined
    const storage: Storage = {
      ...memory,
      // The host loses the bot's REST lease while this answer is on its way.
      lockSchedules: async (botId) => {
        const locked = await memory.lockSchedules(botId)
        if (losing) host?.setOnline(false)
        return locked
      },
    }
    host = botHost(storage)
    await host.start()
    await enableSchedules(storage, host.host, ['0 9 * * *'])
    await host.nextMinute()
    // At 09:00, with the tick due.
    losing = true
    await host.nextMinute()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.ticks()).toEqual([])

    // It serves the bot again, and the 09:00 tick it held back runs.
    losing = false
    host.setOnline(true)
    await host.nextMinute()
    await vi.waitFor(() =>
      expect(host?.ticks()).toEqual([tick('0 9 * * *', '2026-11-02T09:00:00.000Z')]),
    )
  })

  it('run a tick whose bot goes offline while the tick is being claimed', async () => {
    const memory = await inMemoryStorage()
    cleanup.push(() => memory.close())
    let host: ReturnType<typeof botHost> | undefined
    const storage: Storage = {
      ...memory,
      advanceScheduleCursor: async (...args) => {
        const advanced = await memory.advanceScheduleCursor(...args)
        // The 09:00 tick is claimed: no later sync would find it due.
        if (args[2].getTime() === Date.parse('2026-11-02T09:00:00.000Z')) host?.setOnline(false)
        return advanced
      },
    }
    host = botHost(storage)
    await host.start()
    await enableSchedules(storage, host.host, ['0 9 * * *'])
    await host.nextMinute()
    await host.nextMinute()

    await vi.waitFor(() =>
      expect(host?.ticks()).toEqual([tick('0 9 * * *', '2026-11-02T09:00:00.000Z')]),
    )
  })

  it('run the revision another bot host enabled', async () => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const host = botHost(storage)
    await host.start()
    await enableSchedules(storage, host.host, ['0 9 * * *'])
    // Revision 2, published and enabled through a host that also believes it owns the bot.
    await storage.publishWorkflow({
      botId: BOT.id,
      name: 'digest',
      source: '',
      grants,
      events: ['schedule'],
      intents: 0,
      schedules: ['0 9 * * *'],
      actorId: HUMAN,
    })
    await storage.setEnabledRevision(BOT.id, 'digest', 2, HUMAN, new Date(host.clock.date()))
    await host.nextMinute()
    await host.nextMinute()

    await vi.waitFor(() =>
      expect(host.ticks()).toEqual([tick('0 9 * * *', '2026-11-02T09:00:00.000Z')]),
    )
  })

  it.each([
    ['a malformed cron', "schedules: ['0 9 * *']", 'has 4'],
    ['a cron under five minutes apart', "schedules: ['*/2 * * * *']", 'more often than every 5'],
    ['schedules nobody hears', "schedules: ['0 9 * * *']", 'nothing listens', 'messageCreate'],
    [
      'schedules one client declares and another hears',
      "schedules: ['0 9 * * *']",
      'nothing listens',
      'messageCreate',
      "new Client({ intents: [] }).on('schedule', () => {})",
    ],
    ['a schedules string', "schedules: '0 9 * * *'", 'must be an array'],
    [
      'schedules that together fire every minute',
      "schedules: ['*/5 * * * *', '1-59/5 * * * *', '2-59/5 * * * *', '3-59/5 * * * *', '4-59/5 * * * *']",
      'more often than every 5',
    ],
    [
      'one schedule twice, spaced differently',
      "schedules: ['*/5 * * * *', '*/5 * * * * ']",
      'more often than every 5',
    ],
    // Each takes a search for its next firing, every minute.
    [
      'more than ten schedules',
      "schedules: Array.from({ length: 11 }, (_, i) => '0 0 31 2 *' + ' '.repeat(i))",
      'more than 10',
    ],
  ])('refuse to publish %s', async (_case, options, error, event = 'schedule', other = '') => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const { host } = botHost(storage, { isolates: makeIsolateHost() })
    const source = `import { Client } from 'discord.js'
      const client = new Client({ intents: [], ${options} })
      client.on('${event}', () => {})
      ${other}`

    await expect(host.publish(caller, { name: 'digest', source, grants })).rejects.toMatchObject({
      message: expect.stringContaining(error),
    })
  })

  it('fire on the one bot host that holds the bot’s lock, and move when it stops', async () => {
    const server = await storageServer()
    cleanup.push(server.close)
    // Both hosts believe they own the bot, as when their BOT_HOSTS lists disagree.
    const storageA = await server.connect()
    const storageB = await server.connect()
    let stopped = false
    cleanup.push(
      () => storageB.close(),
      () => stopped || storageA.close(),
    )
    const a = botHost(storageA)
    const b = botHost(storageB)
    await a.start()
    await enableSchedules(storageA, a.host, ['*/5 * * * *'])
    // A's 08:59 sync takes the bot's lock.
    await a.nextMinute()
    await b.start()

    // B reaches 09:00 first, but A holds the bot's lock.
    for (let minute = 0; minute < 3; minute += 1) await b.nextMinute()
    for (let minute = 0; minute < 2; minute += 1) await a.nextMinute()
    await vi.waitFor(() =>
      expect(a.ticks()).toEqual([tick('*/5 * * * *', '2026-11-02T09:00:00.000Z')]),
    )
    // A stops and releases its lock.
    await a.host.close()
    await storageA.close()
    stopped = true
    for (let minute = 0; minute < 5; minute += 1) await b.nextMinute()

    await vi.waitFor(() =>
      expect(b.ticks()).toEqual([tick('*/5 * * * *', '2026-11-02T09:05:00.000Z')]),
    )
    expect(a.ticks()).toHaveLength(1)
  })

  it('leave the bot’s lock to the bot host that can fire for it', async () => {
    const server = await storageServer()
    cleanup.push(server.close)
    const storageA = await server.connect()
    const storageB = await server.connect()
    cleanup.push(
      () => storageB.close(),
      () => storageA.close(),
    )
    // Both believe they own the bot, but only A holds its REST traffic, so only A can fire.
    const a = botHost(storageA)
    const b = botHost(storageB)
    b.setOnline(false)
    await b.start()
    await enableSchedules(storageB, b.host, ['*/5 * * * *'])
    // B syncs first, at 08:59, and would take the lock for a bot it can't fire for.
    await b.nextMinute()
    await a.start()

    for (let minute = 0; minute < 3; minute += 1) {
      await b.nextMinute()
      await a.nextMinute()
    }
    await vi.waitFor(() =>
      expect(a.ticks()).toEqual([tick('*/5 * * * *', '2026-11-02T09:00:00.000Z')]),
    )
    expect(b.ticks()).toEqual([])
  })
})

describe('work a workflow schedules', () => {
  /**
   * A bot host running real isolates, with `source` published and enabled as workflow `later`,
   * and a way to send its route a request, as its callers do.
   */
  const scheduling = async (source: string) => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const host = botHost(storage, { isolates: makeIsolateHost() })
    await host.host.publish(caller, { name: 'later', source, grants })
    await host.host.enable(caller, 'later', undefined, 0)
    await host.start()
    const request = async (path = '') => {
      const response = await host.host.serve(
        BOT.id,
        'later',
        {
          method: 'GET',
          url: `https://relay.test/workflows/${BOT.id}/later${path}`,
          headers: [],
          body: '',
        },
        new AbortController().signal,
      )
      return response.text()
    }
    /** The scheduled calls that ran, oldest first, as their records show them. */
    const calls = async () =>
      (await host.host.runs(BOT.id, { limit: 100 }))
        .filter(({ event }) => event.startsWith('schedule '))
        .map(({ event, outcome, logs }) => ({ event, outcome, logs }))
        .reverse()
    return { ...host, request, calls }
  }

  const REMINDER = `
    import { schedule, unschedule } from 'textile'

    export async function remind({ text }, { scheduledAt }) {
      console.log(text, scheduledAt.toISOString())
    }

    export default {
      async fetch(request) {
        const { searchParams } = new URL(request.url)
        const cancel = searchParams.get('cancel')
        if (cancel !== null) return new Response(String(await unschedule(cancel)))
        return new Response(await schedule(searchParams.get('when'), remind, { text: 'stretch' }))
      },
    }
  `

  it('fire a one-off once, in the minute after it falls due, with its payload', async () => {
    const host = await scheduling(REMINDER)
    // At 08:58:30, so it falls due at 09:01:30.
    await host.request('?when=3m')

    // 08:59, 09:00, and 09:01 pass without it; 09:02 fires it, and 09:03 to 09:05 don't again.
    for (let minute = 0; minute < 3; minute += 1) await host.nextMinute()
    expect(await host.calls()).toEqual([])
    for (let minute = 0; minute < 4; minute += 1) await host.nextMinute()

    await vi.waitFor(async () =>
      expect(await host.calls()).toEqual([
        {
          event: 'schedule remind',
          outcome: 'completed',
          logs: ['stretch 2026-11-02T09:01:30.000Z'],
        },
      ]),
    )
  })

  it('repeat a cron schedule until it is cancelled', async () => {
    const host = await scheduling(REMINDER)
    const id = await host.request(`?when=${encodeURIComponent('*/5 * * * *')}`)

    // Through 09:05, then cancelled, through 09:10.
    for (let minute = 0; minute < 7; minute += 1) await host.nextMinute()
    await vi.waitFor(async () => expect(await host.calls()).toHaveLength(2))
    expect(await host.request(`?cancel=${id}`)).toBe('true')
    for (let minute = 0; minute < 5; minute += 1) await host.nextMinute()

    expect((await host.calls()).map(({ logs }) => logs)).toEqual([
      ['stretch 2026-11-02T09:00:00.000Z'],
      ['stretch 2026-11-02T09:05:00.000Z'],
    ])
  })

  it('never fire a one-off cancelled before it falls due', async () => {
    const host = await scheduling(REMINDER)
    const id = await host.request('?when=2m')

    expect(await host.request(`?cancel=${id}`)).toBe('true')
    for (let minute = 0; minute < 5; minute += 1) await host.nextMinute()

    expect(await host.calls()).toEqual([])
    // Nothing is left to cancel.
    expect(await host.request(`?cancel=${id}`)).toBe('false')
  })

  it('publish a closure given through a let alias, then refuse it as schedule() is called, storing nothing', async () => {
    // Publishing reads only calls certainly of Textile's `schedule`; a `let` can be reassigned.
    const host = await scheduling(`
      import { schedule } from 'textile'
      let later = schedule
      export default {
        async fetch() {
          try {
            await later('1h', () => {}, {})
            return new Response('scheduled')
          } catch (error) {
            return new Response(error.message)
          }
        },
      }
    `)

    expect(await host.request()).toBe(
      'schedule() is given an anonymous function as its handler, which is not a top-level export. Each run ends with its work, so a later run can only call a top-level export. Export the handler, as in `export async function lift(payload) { ... }`, and pass it to schedule() by name.',
    )
    expect((await host.host.list(BOT.id)).scheduled.pending).toBe(0)
  })

  it('refuse a payload past its limit, and say where larger data goes', async () => {
    const host = await scheduling(`
      import { schedule } from 'textile'
      export async function remind() {}
      export default {
        async fetch() {
          try {
            await schedule('1h', remind, 'x'.repeat(9000))
            return new Response('scheduled')
          } catch (error) {
            return new Response(error.message)
          }
        },
      }
    `)

    expect(await host.request()).toMatch(/over the 8192-byte limit\. Store the data with kv/)
  })

  it('warn about a timer a run leaves waiting, pointing to schedule()', async () => {
    const host = await scheduling(`
      export default {
        async fetch() {
          setTimeout(() => console.log('too late'), 60_000)
          return new Response('ok')
        },
      }
    `)

    await host.request()

    await vi.waitFor(async () =>
      expect((await host.host.runs(BOT.id, { limit: 1 }))[0]?.logs).toEqual([
        "warn: The run ended with 1 timer still waiting, which won't fire for it: a run ends with its listeners. To run code later, use schedule() from 'textile'.",
      ]),
    )
  })

  it.each([
    ['an arrow function', 'async () => {}', 'async () => { }'],
    ['a function it does not export', 'remind', 'remind'],
  ])('refuse to publish a schedule() given %s, naming it', async (_case, handler, named) => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const { host } = botHost(storage, { isolates: makeIsolateHost() })
    const source = `
      import { schedule } from 'textile'
      async function remind() {}
      export default {
        async fetch() {
          await schedule('1h', ${handler}, {})
          return new Response('ok')
        },
      }
    `

    await expect(host.publish(caller, { name: 'later', source, grants })).rejects.toMatchObject({
      message: `schedule() is given ${named} as its handler, which is not a top-level export.`,
    })
  })

  it('count a time already past as now', () => {
    const now = Date.parse('2026-11-02T09:00:00Z')
    expect(firstFiring({ at: 0 }, now)).toEqual({ cron: null, dueAt: new Date(now) })
  })

  it('refuse a cron that first fires more than 366 days ahead, as a one-off would be', () => {
    // On 1 March 2028, a leap-day cron first fires on 29 February 2032.
    expect(firstFiring('0 0 29 2 *', Date.parse('2028-03-01T00:00:00Z'))).toEqual({
      refusal: `Cron "0 0 29 2 *" doesn't fire within 366 days, the furthest ahead a schedule may first fire.`,
    })
  })
})

describe('scheduled calls on a bot host', () => {
  const OFFLINE_BOT = '456789012345678901'

  /** Workflow `name` of `botId`, published and enabled with no listeners of its own. */
  const enabledWorkflow = async (storage: Storage, botId: string, name: string) => {
    const { workflowId } = await storage.publishWorkflow({
      botId,
      name,
      source: '',
      grants,
      events: ['messageCreate'],
      intents: 0,
      actorId: HUMAN,
    })
    await storage.setEnabledRevision(botId, name, 1, HUMAN, new Date(START))
    return workflowId
  }

  it('fire on the revision enabled while the call was being claimed', async () => {
    const memory = await inMemoryStorage()
    cleanup.push(() => memory.close())
    const workflowId = await enabledWorkflow(memory, BOT.id, 'later')
    const storage: Storage = {
      ...memory,
      claimSchedule: async (...args) => {
        const claimed = await memory.claimSchedule(...args)
        await memory.publishWorkflow({
          botId: BOT.id,
          name: 'later',
          source: '',
          grants,
          events: ['messageCreate'],
          intents: 0,
          actorId: HUMAN,
        })
        await memory.setEnabledRevision(BOT.id, 'later', 2, HUMAN, new Date(START))
        return claimed
      },
    }
    const id = await memory.addSchedule(
      { workflowId, handler: 'lift', payload: '{}', cron: null, dueAt: new Date(START) },
      10,
    )
    const host = botHost(storage)

    await host.start()

    await vi.waitFor(() => expect(host.ticks()).toMatchObject([{ scheduled: { id } }]))
  })

  it("fire an online bot's call behind an offline bot's backlog, which waits", async () => {
    const server = await storageServer()
    cleanup.push(server.close)
    const storage = await server.connect()
    cleanup.push(() => storage.close())
    const backlog = await enabledWorkflow(storage, OFFLINE_BOT, 'bans')
    // More than one sync reads, all due an hour before the online bot's call.
    await server.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
       INSERT INTO workflow_schedules (id, workflow_id, handler, payload, cron, due_at, created_at)
       SELECT 'offline-' || i, ?, 'lift', '{}', NULL, ?, 0 FROM n`,
      backlog,
      START - 60 * MINUTE,
    )
    const reminders = await enabledWorkflow(storage, BOT.id, 'reminders')
    const id = await storage.addSchedule(
      {
        workflowId: reminders,
        handler: 'remind',
        payload: '{"text":"stretch"}',
        cron: null,
        dueAt: new Date(START),
      },
      10,
    )
    const host = botHost(storage)

    await host.start()

    await vi.waitFor(() =>
      expect(host.ticks()).toEqual([
        {
          scheduled: {
            id,
            handler: 'remind',
            payload: { text: 'stretch' },
            scheduledAt: new Date(START).toISOString(),
          },
        },
      ]),
    )
    expect(await storage.dueSchedules(new Date(START), 1000)).toHaveLength(600)
  })

  it("list a bot's pending calls without their payloads", async () => {
    const storage = await inMemoryStorage()
    cleanup.push(() => storage.close())
    const reminders = await enabledWorkflow(storage, BOT.id, 'reminders')
    const payload = '{"auth":{"token":"synthetic-credential"}}'
    const id = await storage.addSchedule(
      { workflowId: reminders, handler: 'remind', payload, cron: null, dueAt: new Date(START) },
      10,
    )
    const { host } = botHost(storage)

    const listing = await host.list(BOT.id)

    expect(listing.scheduled).toEqual({
      pending: 1,
      soonest: [
        {
          id,
          workflowName: 'reminders',
          handler: 'remind',
          cron: null,
          dueAt: new Date(START),
          payloadBytes: payload.length,
        },
      ],
    })
    expect(JSON.stringify(listing)).not.toContain('synthetic-credential')
  })
})
