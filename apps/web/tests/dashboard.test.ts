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

/** The auth server's dashboard API, behind the `AUTH` binding: it knows only `TOKEN`, and lists `bots` for it. */
const authServer = (bots: ReadonlyArray<unknown>) => {
  env.AUTH = {
    fetch: async (input, init) => {
      const url = new URL(input)
      if (url.origin !== AUTH_ORIGIN || url.pathname !== '/api/dashboard/bots')
        return new Response(null, { status: 404 })
      if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`)
        return Response.json({ error: 'invalid_token' }, { status: 401 })
      return Response.json({ bots })
    },
  }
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

it("isn't there where the auth server has no dashboard", async () => {
  authServer(BOTS)
  expect((await request('/dashboard', { headers: await signedIn() })).status).toBe(404)
})
