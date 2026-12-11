import { afterEach, expect, it } from 'vitest'
import { SESSION_COOKIE, seal } from '../src/lib/server/session.ts'
import { AUTH_ORIGIN, env, request, SESSION_KEY } from './server.ts'

const TOKEN = 'auth-server-access-token'

const BOTS = [
  {
    id: '345678901234567890',
    name: 'Solum',
    avatarUrl: 'https://cdn.discordapp.com/embed/avatars/1.png',
    running: true,
    refused: false,
  },
  {
    id: '345678901234567891',
    name: null,
    avatarUrl: 'https://cdn.discordapp.com/embed/avatars/2.png',
    running: false,
    refused: true,
  },
]

/**
 * The auth server's dashboard API, behind the `AUTH` binding: it knows only `TOKEN`, lists `bots` for it, and answers
 * each other path in `answers`. Anything else isn't there.
 */
const authServer = (bots: ReadonlyArray<unknown>, answers: Record<string, unknown> = {}) => {
  const paths: Record<string, unknown> = { bots: { bots }, ...answers }
  env.AUTH = {
    fetch: async (input, init) => {
      const url = new URL(input)
      const answer = paths[url.pathname.replace('/api/dashboard/', '')]
      if (url.origin !== AUTH_ORIGIN || answer === undefined)
        return Response.json({ error: 'not_found' }, { status: 404 })
      if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`)
        return Response.json({ error: 'invalid_token' }, { status: 401 })
      return Response.json(answer)
    },
  }
}

const [SOLUM] = BOTS as [(typeof BOTS)[number]]
const VIEWER = '234567890123456789'
const WORKFLOWS = {
  [`bots/${SOLUM.id}/workflows`]: {
    bot: SOLUM,
    workflows: {
      workflows: [
        {
          name: 'greeter',
          latestRevision: 3,
          enabled: {
            revision: 2,
            events: ['messageCreate'],
            route: null,
            schedules: ['0 9 * * *'],
          },
        },
        { name: 'retired', latestRevision: 1, enabled: null },
      ],
    },
  },
  [`bots/${SOLUM.id}/workflows/greeter`]: {
    revisions: [3, 2, 1].map((revision) => ({
      revision,
      publishedBy: revision === 3 ? '999999999999999999' : VIEWER,
      publishedAt: '2026-12-11T16:05:00.000Z',
    })),
    runs: [
      {
        id: 7,
        revision: 2,
        event: 'MESSAGE_CREATE',
        outcome: 'threw',
        error: 'TypeError: nope',
        logs: ['token [redacted]'],
        receivedAt: '2026-12-11T16:06:00.000Z',
        finishedAt: '2026-12-11T16:06:02.400Z',
      },
    ],
    viewer: VIEWER,
  },
  [`bots/${SOLUM.id}/workflows/greeter/revisions/2`]: {
    revision: {
      revision: 2,
      publishedBy: VIEWER,
      publishedAt: '2026-12-11T16:05:00.000Z',
      source: "client.on('messageCreate', greet)",
      packages: ['ms@2.1.3'],
      events: ['messageCreate'],
      schedules: [],
      route: false,
    },
  },
}

const signedIn = async (token = TOKEN) => ({
  cookie: `${SESSION_COOKIE}=${await seal(SESSION_KEY, SESSION_COOKIE, { token }, 3600)}`,
})

afterEach(() => {
  delete env.AUTH
  delete env.DASHBOARD
})

it('lists the bots the signed-in person manages, with whether Textile runs each', async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS)
  const response = await request('/dashboard', { headers: await signedIn() })
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  const html = await response.text()
  expect(html).toContain('Solum')
  expect(html).toContain('Running')
  // Discord couldn't name it, and refused its token.
  expect(html).toContain('Unnamed bot')
  expect(html).toContain('345678901234567891')
  expect(html).toContain('Token refused')
  // The header's pill is Dashboard here, so signing out is on the page.
  expect(html).toMatch(
    /<form method="POST" action="\/logout"[^>]*>\s*<button[^>]*>Sign out<\/button>/,
  )
})

it('tells someone with no bots yet how to bring one', async () => {
  env.DASHBOARD = 'on'
  authServer([])
  const html = await (await request('/dashboard', { headers: await signedIn() })).text()
  expect(html).toContain('No bots yet')
  expect(html).toContain('href="/docs/connecting/"')
})

it('sends someone signed out, or whose sign-in the auth server refuses, to sign in', async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS)
  const signedOut = await request('/dashboard')
  expect(signedOut.status).toBe(303)
  expect(signedOut.headers.get('location')).toBe('/login')

  const stale = await request('/dashboard', { headers: await signedIn('an-expired-token') })
  expect(stale.status).toBe(303)
  expect(stale.headers.get('location')).toBe('/login')
  // The refused session is dropped, so signing in starts afresh.
  expect(stale.headers.getSetCookie().join()).toContain(`${SESSION_COOKIE}=;`)
})

it("lists a bot's workflows, with what runs and what sets each off", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const html = await (await request(`/dashboard/${SOLUM.id}`, { headers: await signedIn() })).text()
  expect(html).toContain('Solum')
  expect(html).toContain(`href="/dashboard/${SOLUM.id}/greeter"`)
  expect(html).toContain('Revision 2 running')
  expect(html).toContain('revision 3 not enabled')
  expect(html).toContain('messageCreate, cron 0 9 * * *')
  expect(html).toMatch(/Disabled/)
})

it("shows a workflow's running revision's source, who published each revision, and its runs' logs", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const html = await (
    await request(`/dashboard/${SOLUM.id}/greeter`, { headers: await signedIn() })
  ).text()
  // The running revision is the one shown, ringed among the kept ones.
  expect(html).toMatch(/aria-current="page"[^>]*>\s*Revision 2/)
  expect(html).toContain('href="?revision=3"')
  expect(html).toContain('Published by you on')
  expect(html).toContain('ms@2.1.3')
  expect(html).toContain('greet')
  expect(html).toContain('Threw')
  expect(html).toContain('MESSAGE_CREATE')
  expect(html).toContain('2.4 s')
  expect(html).toContain('TypeError: nope')
  expect(html).toContain('token [redacted]')
})

it("is 404 for a bot or workflow the person can't see", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const headers = await signedIn()
  expect((await request('/dashboard/999999999999999999', { headers })).status).toBe(404)
  expect((await request(`/dashboard/${SOLUM.id}/missing`, { headers })).status).toBe(404)
})

it("isn't there where the auth server has no dashboard", async () => {
  authServer(BOTS)
  expect((await request('/dashboard', { headers: await signedIn() })).status).toBe(404)
})
