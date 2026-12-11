import { expect, it } from 'vitest'
import { prepareScript } from '../src/bundle.ts'
import { readsOnly, writeSummary } from '../src/dispatch.ts'
import { makeIsolateHost } from '../src/isolate-host.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }

it("says why a self-hosted runner's workflow has no database", async () => {
  const outcome = await makeIsolateHost().run({
    botId: BOT.id,
    queue: BOT.id,
    botUser: BOT,
    modules: await prepareScript(
      "import { db } from 'textile'\nexport default () => db.prepare('SELECT 1').first()",
    ),
    timeoutMs: 15_000,
    broker: async () => new Response(null, { status: 404 }),
  })

  expect(outcome).toMatchObject({
    outcome: 'threw',
    error: { message: expect.stringContaining('not on a self-hosted runner') },
  })
})

it('runs only plain reads without a preview', () => {
  const reads = [
    'SELECT * FROM ledger',
    '  -- the balance\n/* of one member */ select coins from balances where member = ?;',
    '\t/* first comment */\n-- second comment\n/* third comment */ VALUES (1); ;\t',
    'EXPLAIN QUERY PLAN SELECT 1',
    'VALUES (1)',
  ]
  const writes = [
    'DELETE FROM ledger',
    'WITH gone AS (SELECT 1) DELETE FROM ledger',
    'SELECT 1; DROP TABLE ledger',
    "SELECT ';'",
    // Every PRAGMA, since some change the database with no `=`.
    'PRAGMA optimize',
    'PRAGMA table_info(ledger)',
    'PRAGMA foreign_keys = OFF',
    'CREATE TABLE t (v)',
    '/* SELECT */ UPDATE balances SET coins = 0',
    '/* unfinished comment SELECT 1',
    '-- SELECT 1',
  ]

  expect(reads.filter(readsOnly)).toEqual(reads)
  expect(writes.filter(readsOnly)).toEqual([])
})

it('classifies SQL in time linear in its length', () => {
  const started = performance.now()

  expect(readsOnly(`SELECT 1${'\t'.repeat(200_000)}x`)).toBe(true)
  expect(readsOnly(`${'\t'.repeat(200_000)};`)).toBe(false)

  expect(performance.now() - started).toBeLessThan(1_000)
})

it('sums a write up for the change log by its statement and table, never a value', () => {
  expect(writeSummary("INSERT INTO scores VALUES ('sam', 1)")).toBe('INSERT INTO scores')
  expect(writeSummary('insert or replace\n  into "scores" (a) values (?)')).toBe(
    'INSERT OR REPLACE INTO "scores"',
  )
  expect(writeSummary("-- 'sam' again\nUPDATE scores SET score = 9 WHERE player = 'sam'")).toBe(
    'UPDATE scores',
  )
  expect(writeSummary('CREATE TABLE IF NOT EXISTS scores (player TEXT)')).toBe(
    'CREATE TABLE IF NOT EXISTS scores',
  )
  expect(writeSummary('DELETE FROM scores; DROP TABLE scores;')).toBe('DELETE FROM scores and more')
  // A name in full: with its schema, or quoted with a space in it.
  expect(writeSummary('INSERT INTO main.scores VALUES (1)')).toBe('INSERT INTO main.scores')
  expect(writeSummary('DELETE FROM "order items" WHERE 1')).toBe('DELETE FROM "order items"')
  // What it can't name, it gives by its first keyword alone, or not at all.
  expect(writeSummary("WITH x AS (SELECT 'sam') INSERT INTO scores SELECT * FROM x")).toBe('WITH')
  expect(writeSummary("'sam'")).toBe('SQL')
})
