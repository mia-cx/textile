import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { storageServer } from '@textile/storage/testing'
import { expect, it } from 'vitest'

const BOT_ID = '111111111111111111'
const PERSON = '222222222222222222'
const SCRIPT = new URL('../scripts/seal-revisions.ts', import.meta.url).pathname

it('seals the revisions someone checked, and none once any of them changed', async () => {
  const server = await storageServer()
  const storage = await server.connect()
  const publish = (name: string) =>
    storage.publishWorkflow({
      botId: BOT_ID,
      name,
      source: `// ${name}`,
      packages: [],
      grants: { operations: [], families: [], hosts: [], agents: [] },
      events: [],
      intents: 0,
      route: true,
      schedules: [],
      actorId: PERSON,
    })
  const run = async (...args: string[]) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: {
        PATH: process.env.PATH,
        STORAGE_URL: server.connection.url,
        STORAGE_SECRET: server.connection.secret,
      },
    })
    child.stdin.end(Buffer.alloc(32, 1).toString('base64'))
    const [out, error, [code]] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      once(child, 'close'),
    ])
    return { out, error, code, fingerprint: /fingerprint (\w+)/.exec(out)?.[1] ?? '' }
  }
  const unsealed = async () => (await storage.unsealedRevisions()).map(({ name }) => name)
  await publish('greeter')
  await publish('counter')

  const listed = await run()
  expect(listed).toMatchObject({ code: 0, error: '' })
  expect(listed.out).toMatch(
    /greeter {2}revision 1 {2}published .* by 2{18}\n +grants \{"operations"/,
  )
  expect(listed.out).toContain('2 unsealed revision(s)')
  expect(await unsealed()).toEqual(['counter', 'greeter'])

  // Its code changes after the list was checked.
  await server.sql("UPDATE workflow_revisions SET source = 'changed' WHERE source = '// greeter'")
  const refused = await run('--seal', listed.fingerprint)
  expect(refused.code).toBe(1)
  expect(refused.error).toContain('nothing was sealed')
  expect(await unsealed()).toEqual(['counter', 'greeter'])

  const sealed = await run('--seal', refused.fingerprint)
  expect(sealed.out).toContain('Sealed 2 of them.')
  expect(await unsealed()).toEqual([])
  await storage.close()
  await server.close()
}, 60_000)
