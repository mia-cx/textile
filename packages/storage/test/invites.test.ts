import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Storage } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const MIA = '111111111111111111'
const PEOPLE = Array.from({ length: 7 }, (_, n) => `20000000000000000${n}`)
const [ANA, BO, CAS] = PEOPLE as [string, string, string]
const DAY_MS = 24 * 60 * 60 * 1000

let server: Awaited<ReturnType<typeof storageServer>>
let storage: Storage

beforeAll(async () => {
  server = await storageServer()
  storage = await server.connect()
}, 60_000)
afterAll(() => server?.close())
beforeEach(async () => {
  await server.sql('DELETE FROM invited_people')
  await server.sql('DELETE FROM invite_links')
  // Central's list names Mia alone.
  await storage.setAllowedUsers([MIA])
})

const link = async (limit = 100, endsAt: Date | null = null) =>
  (await storage.makeInviteLink({ name: 'post', limit, endsAt })) ?? ''

describe('joining by invite', () => {
  it('lets someone in once, whichever links they open after, and counts them once', async () => {
    const code = await link()
    expect(await storage.isAllowedUser(ANA)).toBe(false)
    expect(await storage.useInvite(code, ANA)).toBe(true)
    expect(await storage.isAllowedUser(ANA)).toBe(true)
    expect(await storage.isInvited(ANA)).toBe(true)

    const { code: mias } = await storage.ownInvite(MIA)
    expect(await storage.useInvite(code, ANA)).toBe(true)
    expect(await storage.useInvite(mias, ANA)).toBe(true)
    expect(await storage.inviteLinks()).toMatchObject([{ name: 'post', joined: 1 }])
    expect(await storage.ownInvite(MIA)).toMatchObject({ left: 5 })
  })

  it('gives the last invite to exactly one of the people who use it at once', async () => {
    // Several links at once, so requests for each overlap in the Worker.
    const races = await Promise.all(
      Array.from({ length: 6 }, async (_, race) => ({
        code: await storage.makeInviteLink({ name: `race ${race}`, limit: 1, endsAt: null }),
        people: Array.from({ length: 6 }, (_, n) => `30000000000000${race}00${n}`),
      })),
    )
    await Promise.all(
      races.map(async ({ code = '', people }) => {
        const joined = await Promise.all(people.map((person) => storage.useInvite(code, person)))
        expect(joined.filter(Boolean)).toHaveLength(1)
        expect(await Promise.all(people.map(storage.isAllowedUser))).toEqual(joined)
        expect(await storage.inviteState(code)).toBe('used-up')
      }),
    )
  })

  it('refuses a link past its end date, turned off, or never made, and says which', async () => {
    const ended = await link(100, new Date(Date.now() - DAY_MS))
    const { code: stopped } = await storage.ownInvite(MIA)
    await storage.replaceInvite(MIA)
    for (const [code, state] of [
      [ended, 'ended'],
      [stopped, 'stopped'],
      ['never-made', 'unknown'],
    ] as const) {
      expect(await storage.inviteState(code)).toBe(state)
      expect(await storage.useInvite(code, ANA)).toBe(false)
    }
    expect(await storage.isAllowedUser(ANA)).toBe(false)
  })
})

describe("a person's own link", () => {
  it('stays the same until they replace it, and a new one brings no new invites', async () => {
    const first = await storage.ownInvite(MIA)
    expect(first).toMatchObject({ left: 5, limit: 5 })
    expect(await storage.ownInvite(MIA)).toEqual(first)
    await storage.useInvite(first.code, ANA)
    await storage.useInvite(first.code, BO)
    await storage.replaceInvite(MIA)

    const second = await storage.ownInvite(MIA)
    expect(second.code).not.toBe(first.code)
    expect(second.left).toBe(3)
    const rest = await Promise.all(
      PEOPLE.slice(2).map((person) => storage.useInvite(second.code, person)),
    )
    expect(rest.filter(Boolean)).toHaveLength(3)
    expect(await storage.ownInvite(MIA)).toMatchObject({ left: 0 })
  })

  it('works only while its maker has access, by invite or by the list', async () => {
    const mias = await storage.ownInvite(MIA)
    await storage.useInvite(mias.code, ANA)
    const anas = await storage.ownInvite(ANA)
    expect(await storage.inviteState(anas.code)).toBe('open')

    await storage.removePerson(ANA)
    await storage.setAllowedUsers([])
    for (const { code } of [anas, mias]) {
      expect(await storage.inviteState(code)).toBe('stopped')
      expect(await storage.useInvite(code, BO)).toBe(false)
    }
  })
})

describe('removing someone', () => {
  it('ends their access, and no other invite brings them back', async () => {
    const code = await link()
    await storage.useInvite(code, ANA)
    await storage.removePerson(ANA)
    expect(await storage.isAllowedUser(ANA)).toBe(false)
    expect(await storage.isInvited(ANA)).toBe(false)
    const { code: another } = await storage.ownInvite(MIA)
    expect(await storage.useInvite(another, ANA)).toBe(false)
    expect(await storage.isAllowedUser(ANA)).toBe(false)
    // The invite they used stays used.
    expect(await storage.inviteLinks()).toMatchObject([{ joined: 1 }])
  })

  it('keeps out someone who was only ever on the list, once they are off it', async () => {
    const code = await link()
    await storage.removePerson(MIA)
    expect(await storage.isAllowedUser(MIA)).toBe(true)
    await storage.setAllowedUsers([])
    expect(await storage.useInvite(code, MIA)).toBe(false)
    expect(await storage.isAllowedUser(MIA)).toBe(false)
  })
})

describe('the owner’s script', () => {
  const script = fileURLToPath(new URL('../scripts/invites.ts', import.meta.url))
  const invites = async (...args: string[]) => {
    const { url, secret } = server.connection
    const env = {
      ...process.env,
      STORAGE_URL: url,
      STORAGE_SECRET: secret,
      SITE_URL: 'https://textile.test',
    }
    return (await promisify(execFile)(process.execPath, [script, ...args], { env })).stdout
  }

  it('makes a link that works, says who joined by it, turns it off, and removes someone', async () => {
    const made = await invites('make', 'launch post', '2', '2999-01-31')
    const code = /https:\/\/textile\.test\/invite\/(\S+)/.exec(made)?.[1] ?? ''
    expect(await storage.useInvite(code, ANA)).toBe(true)
    await storage.useInvite((await storage.ownInvite(MIA)).code, CAS)

    const listed = await invites()
    expect(listed).toMatch(/launch post.*1 of 2 joined.*until 2999-01-31/)
    expect(listed).toMatch(new RegExp(`${ANA}.*launch post`))
    expect(listed).toMatch(new RegExp(`${CAS}.*invited by ${MIA}`))

    await invites('stop', 'launch post')
    expect(await storage.useInvite(code, BO)).toBe(false)
    await invites('remove', ANA)
    expect(await storage.isAllowedUser(ANA)).toBe(false)
    // The list in the secret is not this script's to change, so it says who is still on it.
    expect(await invites('remove', MIA)).toContain('DISCORD_OAUTH_ALLOWED_USER_IDS')
  })

  it('undoes a removal, which gives nobody access they never had', async () => {
    const code = await link()
    await storage.useInvite(code, ANA)
    expect(await invites('remove', ANA)).not.toContain('never joined')
    // BO's ID, typed by mistake: they are kept out all the same, and it says so.
    expect(await invites('remove', BO)).toContain(`${BO} never joined by invite`)
    expect(await storage.useInvite(code, BO)).toBe(false)

    await invites('restore', ANA, BO)
    expect(await storage.isAllowedUser(ANA)).toBe(true)
    expect(await storage.isAllowedUser(BO)).toBe(false)
    expect(await storage.useInvite(code, BO)).toBe(true)
  })

  it.each([
    ['a limit that is no number', ['make', 'post', 'many']],
    ['an end date that is none', ['make', 'post', '5', '2027-02-31']],
    ['an end date that has passed', ['make', 'post', '5', '2026-01-31']],
    ['an ID that is none', ['remove', 'ana']],
    ['to restore an ID that is none', ['restore', 'ana']],
    ['a link nobody made', ['stop', 'nothing']],
    ['a command it does not have', ['delete', 'post']],
  ])('refuses %s, changing nothing', async (_, args) => {
    await expect(invites(...args)).rejects.toThrow()
    expect(await storage.inviteLinks()).toEqual([])
    expect(await storage.invitedPeople()).toEqual([])
  })
})
