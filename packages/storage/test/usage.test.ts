import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
/** As today began: pruning goes by the clock, so what it leaves does too. */
const MIDNIGHT = Math.floor(Date.now() / DAY_MS) * DAY_MS
const NOW = new Date(MIDNIGHT + 1_000)

/** The date `days` after yesterday's, the first one these tests record. */
const date = (days = 0) => new Date(MIDNIGHT + (days - 1) * DAY_MS).toISOString().slice(0, 10)

const [MIA, ANA, BO, CAS, DEE] = [
  '111111111111111111',
  '200000000000000001',
  '200000000000000002',
  '200000000000000003',
  '200000000000000004',
] as const
const [SOLUM, LUNA, ASTER, VESPER] = [
  '345678901234567891',
  '345678901234567892',
  '345678901234567893',
  '345678901234567894',
] as const

let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage

beforeAll(async () => {
  server = await storageServer()
  storage = await server.connect()
}, 60_000)
afterAll(() => server?.close())
beforeEach(async () => {
  for (const table of [
    'usage_days',
    'invited_people',
    'invite_links',
    'client_grants',
    'bots',
    'workflows',
    'workflow_changes',
    'sqlite_sequence',
  ])
    await server.sql(`DELETE FROM ${table}`)
  await storage.setAllowedUsers([MIA])
})

/** `userId`'s agent `id`, last used at `at`, or never. */
const agent = async (id: string, userId: string, at: number | null) => {
  await storage.createClientGrant({ id, userId, clientId: 'client', clientName: `${id}'s agent` })
  await server.sql(
    `UPDATE client_grants SET created_at = ?, last_used_at = ${at ?? 'NULL'} WHERE id = ?`,
    at ?? MIDNIGHT - HOUR_MS,
    id,
  )
}
const publish = (botId: string, name: string) =>
  storage.publishWorkflow({
    botId,
    name,
    source: '',
    grants: { operations: [], families: [], hosts: [], agents: [] },
    events: [],
    intents: 0,
    actorId: MIA,
  })
const enable = async (botId: string, name: string) => {
  const { revision, workflowId } = await publish(botId, name)
  await storage.setEnabledRevision(botId, name, revision, MIA, new Date())
  return workflowId
}
const run = (workflowId: string, keep = 100) =>
  storage.recordWorkflowRun(
    {
      workflowId,
      revision: 1,
      event: 'MESSAGE_CREATE',
      outcome: 'completed',
      error: null,
      logs: [],
      receivedAt: NOW,
      finishedAt: NOW,
    },
    keep,
  )
/** What recording the day before `now` stored for it. */
const recorded = async (now = NOW, waitlist: number | null = null) => {
  await storage.recordUsage(now, waitlist)
  return (await storage.usageDays(1))[0]?.totals
}

describe('a day’s totals', () => {
  it('count each person with access once, listed or invited, and nobody removed', async () => {
    const code = (await storage.makeInviteLink({ name: 'post', limit: 9, endsAt: null })) ?? ''
    for (const person of [MIA, ANA, BO]) await storage.useInvite(code, person)
    await storage.removePerson(BO)
    await storage.removePerson(CAS)
    expect(await recorded()).toMatchObject({ peopleWithAccess: 2 })

    // Being removed takes an invite away, not a place on central's list.
    await storage.removePerson(MIA)
    expect(await storage.isAllowedUser(MIA)).toBe(true)
    expect(await storage.usageNow(NOW)).toMatchObject({ peopleWithAccess: 2 })
  })

  it('count the people whose agents were used that day, and in the 7 and 30 days up to it', async () => {
    await storage.setAllowedUsers([MIA, ANA, BO, CAS])
    await agent('mia-laptop', MIA, MIDNIGHT - 1)
    await agent('mia-phone', MIA, MIDNIGHT - DAY_MS)
    await agent('ana', ANA, MIDNIGHT - DAY_MS - 1)
    await agent('bo', BO, MIDNIGHT - 30 * DAY_MS)
    await agent('cas', CAS, MIDNIGHT - 30 * DAY_MS - 1)
    await agent('never', CAS, null)
    // Refused for want of access, though its use was noted.
    await agent('dee', DEE, MIDNIGHT - 1)
    // Revoking it later doesn't undo that it was used.
    await storage.revokeClientGrant(MIA, 'mia-laptop')
    // Nothing the longest count needs is pruned by the time a day can still be recorded.
    await server.sql(
      'DELETE FROM client_grants WHERE last_used_at < ?',
      NOW.getTime() - 31 * DAY_MS,
    )
    expect(await recorded()).toMatchObject({ activeDay: 1, active7Days: 2, active30Days: 3 })
    expect(await storage.usageNow(new Date(MIDNIGHT - 1))).toMatchObject({ activeDay: 1 })
    // A new day, in which nobody did anything yet.
    expect(await storage.usageNow(NOW)).toMatchObject({ activeDay: 0, active7Days: 2 })
  })

  it('count connected agents, without those revoked or whose sign-in lapsed', async () => {
    await agent('used', MIA, MIDNIGHT - 1)
    await agent('new', MIA, null)
    await agent('revoked', MIA, MIDNIGHT - 1)
    await agent('lapsed', MIA, MIDNIGHT - 32 * DAY_MS)
    await storage.revokeClientGrant(MIA, 'revoked')
    expect(await recorded()).toMatchObject({ agents: 2 })
  })

  it('count bots stored, kept online, and with enabled workflows', async () => {
    for (const bot of [SOLUM, LUNA, ASTER, VESPER])
      await storage.storeSealedToken(bot, 'sealed', `mark-${bot}`)
    await enable(SOLUM, 'greeter')
    await enable(SOLUM, 'standup')
    await publish(LUNA, 'draft')
    await storage.holdBot(LUNA, { actorId: MIA, via: 'dashboard' })
    // Kept online, but Discord refused its token.
    await storage.holdBot(ASTER, { actorId: MIA, via: 'dashboard' })
    await storage.setBotOffline(ASTER, { rejectedCode: 4004 })
    expect(await recorded()).toMatchObject({
      bots: 4,
      botsKeptOnline: 2,
      botsWithWorkflows: 1,
      enabledWorkflows: 2,
    })
  })

  it('count every run so far, also those trimmed, expired, or deleted with their workflow', async () => {
    expect(await storage.usageNow(NOW)).toMatchObject({ runs: 0 })
    const greeter = await enable(SOLUM, 'greeter')
    for (let n = 0; n < 5; n++) await run(greeter, 2)
    expect(await server.sql('SELECT count(*) AS kept FROM workflow_runs')).toEqual([{ kept: 2 }])
    const standup = await enable(SOLUM, 'standup')
    await run(standup)
    await storage.deleteWorkflow(SOLUM, 'standup', MIA)
    await expect(run(standup)).rejects.toThrow()
    await storage.pruneWorkflowRuns(new Date(NOW.getTime() + 1))
    expect(await server.sql('SELECT id FROM workflow_runs')).toEqual([])
    expect(await recorded()).toMatchObject({ runs: 6 })
  })

  it('count what was published that day, also of a workflow deleted since', async () => {
    for (const name of ['before', 'first', 'last', 'after']) await publish(SOLUM, name)
    await storage.deleteWorkflow(SOLUM, 'first', MIA)
    for (const [name, at] of [
      ['before', MIDNIGHT - DAY_MS - 1],
      ['first', MIDNIGHT - DAY_MS],
      ['last', MIDNIGHT - 1],
      ['after', MIDNIGHT],
    ] as const)
      await server.sql('UPDATE workflow_changes SET at = ? WHERE workflow_name = ?', at, name)
    expect(await recorded()).toMatchObject({ publishes: 2 })
    expect(await storage.usageNow(NOW)).toMatchObject({ publishes: 1 })
  })

  it('hold central’s count of the waitlist, where it has one', async () => {
    expect(await recorded(NOW, 0)).toMatchObject({ waitlistEntries: 0 })
    await server.sql('DELETE FROM usage_days')
    expect(await recorded(NOW, null)).not.toHaveProperty('waitlistEntries')
  })
})

describe('recording', () => {
  it('records a day once, whoever asks again, and lists the newest days oldest first', async () => {
    await Promise.all([storage.recordUsage(NOW, 3), storage.recordUsage(NOW, 3)])
    const first = await storage.usageDays(9)
    expect(first).toEqual([{ day: date(), totals: expect.objectContaining({ bots: 0 }) }])

    await storage.storeSealedToken(SOLUM, 'sealed', 'mark')
    await storage.recordUsage(new Date(NOW.getTime() + HOUR_MS), 4)
    expect(await storage.usageDays(9)).toEqual(first)

    for (const days of [1, 2]) await storage.recordUsage(new Date(NOW.getTime() + days * DAY_MS), 4)
    expect((await storage.usageDays(2)).map(({ day, totals }) => [day, totals.bots])).toEqual([
      [date(1), 1],
      [date(2), 1],
    ])
  })

  it('leaves out a day it is over two hours late for, when newer uses hid that day’s', async () => {
    await storage.recordUsage(new Date(MIDNIGHT + 2 * HOUR_MS), null)
    expect(await storage.usageDays(9)).toEqual([])
    await storage.recordUsage(new Date(MIDNIGHT + 2 * HOUR_MS - 1), null)
    expect(await storage.usageDays(9)).toHaveLength(1)
  })

  it('keeps no ID or name of who or what it counted, only days, metrics, and numbers', async () => {
    const code = (await storage.makeInviteLink({ name: 'post', limit: 9, endsAt: null })) ?? ''
    await storage.useInvite(code, ANA)
    await agent('grant-of-mia', MIA, MIDNIGHT - 1)
    await storage.storeSealedToken(SOLUM, 'sealed-token', 'mark-of-solum')
    const workflowId = await enable(SOLUM, 'greeter')
    await run(workflowId)
    await storage.recordUsage(NOW, 1)

    const rows = await server.sql('SELECT * FROM usage_days')
    expect(rows).toHaveLength(12)
    for (const row of rows)
      expect(row).toEqual({
        day: date(),
        metric: expect.stringMatching(/^[a-zA-Z0-9]+$/),
        value: expect.any(Number),
      })
    const shown = JSON.stringify([rows, await storage.usageNow(NOW), await storage.usageDays(9)])
    for (const seeded of [
      MIA,
      ANA,
      SOLUM,
      code,
      workflowId,
      'grant-of-mia',
      'greeter',
      'post',
      'mark-of-solum',
    ])
      expect(shown).not.toContain(seeded)
  })
})
