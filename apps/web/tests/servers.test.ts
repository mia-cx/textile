import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SESSION_COOKIE, seal } from '../src/lib/server/session.ts'
import { AUTH_ORIGIN, cookiesOf, env, ORIGIN, request, SESSION_KEY } from './server.ts'

const TOKEN = 'auth-server-access-token'
const NEW_TOKEN = 'auth-server-access-token-with-servers'
const SERVER = { id: '223456789012345678', name: 'Weavers', iconUrl: null }
const BOT = '345678901234567890'
const FEATURE = `${BOT}/welcome/autorole`
const [MEMBER, GUEST, ADMIN] = ['523456789012345678', '523456789012345679', '523456789012345680']
const [GENERAL, QUIET] = ['123456789012345678', '123456789012345679']

const setting = (name: string, type: string, more: object = {}) => ({
  name,
  type,
  list: false,
  description: `What ${name} is for`,
  ...more,
})

/** A server whose autorole gives ADMIN, which the person couldn't choose themselves. */
const ANSWER = {
  server: SERVER,
  bots: [
    {
      id: BOT,
      name: 'Welcomer',
      avatarUrl: 'https://cdn.discordapp.com/embed/avatars/1.png',
      features: [
        {
          workflow: 'welcome',
          name: 'autorole',
          description: 'Give new members a role',
          settings: [
            setting('role', 'role'),
            setting('bots', 'boolean', { default: true }),
            setting('delay', 'integer', { default: 5 }),
            setting('greeting', 'string', { maxLength: 500 }),
            setting('quiet', 'channel', { list: true }),
            setting('trusted', 'user', { list: true }),
          ],
          values: { role: ADMIN, greeting: 'Hello', quiet: [GENERAL] },
        },
        {
          workflow: 'welcome',
          name: 'levels',
          description: 'Count messages',
          settings: [setting('min_level', 'integer')],
          values: null,
        },
      ],
    },
  ],
  roles: [
    { id: ADMIN, name: 'Admin', choosable: false },
    { id: MEMBER, name: 'Member', choosable: true },
    { id: GUEST, name: 'Guest', choosable: true },
  ],
  channels: [
    {
      category: 'Lobby',
      channels: [
        { id: '123456789012345677', name: 'Lobby' },
        { id: GENERAL, name: 'general' },
        { id: QUIET, name: 'quiet' },
      ],
    },
  ],
}

/** Every change the fake auth server received: its path below the dashboard's API, and its body. */
let changes: Array<{ readonly path: string; readonly body: unknown }>
/** Why it refuses changes, if it does. */
let refusal: string | undefined
/** What it lists while it can't ask every bot; undefined while it can. */
let unsure: ReadonlyArray<typeof SERVER> | undefined

/** The auth server behind the `AUTH` binding: it lists servers for `NEW_TOKEN` alone, whose sign-in asked Discord. */
const authServer = async (input: string, init?: RequestInit) => {
  const { pathname } = new URL(input)
  if (pathname === '/register') return Response.json({ client_id: 'registered' }, { status: 201 })
  if (pathname === '/token') return Response.json({ access_token: NEW_TOKEN, expires_in: 3600 })
  const bearer = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '')
  if (bearer !== TOKEN && bearer !== NEW_TOKEN) return new Response(null, { status: 401 })
  const path = pathname.replace('/api/dashboard/', '')
  if (init?.method === 'POST') {
    changes.push({ path, body: JSON.parse(String(init.body)) })
    return refusal === undefined
      ? Response.json({ done: 'set' })
      : Response.json({ error: refusal }, { status: 422 })
  }
  if (path === 'servers') {
    return bearer === NEW_TOKEN
      ? Response.json({ servers: unsure ?? [SERVER], incomplete: unsure !== undefined })
      : Response.json({ error: 'guilds_scope' }, { status: 403 })
  }
  if (path !== `servers/${SERVER.id}`) {
    return Response.json({ error: 'not_found' }, { status: 404 })
  }
  // By the time a change was refused, someone else has greeted differently.
  return new Response(
    JSON.stringify({ ...ANSWER, incomplete: unsure !== undefined }).replace(
      '"greeting":"Hello"',
      changes.length > 0 ? '"greeting":"Theirs"' : '$&',
    ),
  )
}

const signedIn = async (token = TOKEN) => ({
  cookie: `${SESSION_COOKIE}=${await seal(SESSION_KEY, SESSION_COOKIE, { token }, 3600)}`,
})
const page = async (path: string, token?: string) =>
  (await request(path, { headers: await signedIn(token) })).text()

beforeEach(() => {
  changes = []
  refusal = undefined
  unsure = undefined
  env.DASHBOARD = 'on'
  env.AUTH = { fetch: authServer }
})
afterEach(() => {
  delete env.DASHBOARD
  delete env.AUTH
})

describe('finding a server', () => {
  it('lists the servers a person can configure', async () => {
    const html = await page('/servers', NEW_TOKEN)
    expect(html).toContain('Weavers')
    expect(html).toContain(`href="/servers/${SERVER.id}"`)
    expect(
      (await request('/servers/999999999999999999', { headers: await signedIn() })).status,
    ).toBe(404)
  })

  it('says when a server or bot may be missing, and never that there are none', async () => {
    expect(await page('/servers', NEW_TOKEN)).not.toContain('may be missing')

    unsure = [SERVER]
    expect(await page('/servers', NEW_TOKEN)).toContain('Some servers may be missing')
    expect(await page(`/servers/${SERVER.id}`)).toContain('Some bots may be missing')

    unsure = []
    const none = await page('/servers', NEW_TOKEN)
    expect(none).toContain("Your servers couldn't be checked")
    expect(none).not.toContain('No servers to configure')
  })

  it('asks Discord for their servers without signing anyone out, whether they agree or cancel', async () => {
    expect(await page('/servers')).toContain('href="/login?servers"')

    const { cookie } = await signedIn()
    const leave = await request('/login?servers', { headers: { cookie } })
    const authorize = new URL(leave.headers.get('location') ?? '')
    expect(authorize.origin + authorize.pathname).toBe(`${AUTH_ORIGIN}/authorize`)
    expect(cookiesOf(leave)).not.toContain(SESSION_COOKIE)
    const back = (answer: Record<string, string>) =>
      request(
        `/auth/callback?${new URLSearchParams({ state: authorize.searchParams.get('state') ?? '', iss: AUTH_ORIGIN, ...answer })}`,
        { headers: { cookie: `${cookie}; ${cookiesOf(leave)}` } },
      )

    const cancelled = await back({ error: 'access_denied' })
    expect(cancelled.headers.get('location')).toBe('/servers')
    expect(cookiesOf(cancelled)).not.toContain(SESSION_COOKIE)

    const agreed = await back({ code: 'the-code' })
    expect(agreed.headers.get('location')).toBe('/servers')
    const session = await request('/servers', { headers: { cookie: cookiesOf(agreed) } })
    expect(await session.text()).toContain('Weavers')
  })

  it('brings someone signed out back to their servers once they sign in', async () => {
    const response = await request(`/servers/${SERVER.id}`)
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/login?servers')
  })
})

describe('a feature’s form', () => {
  /** The form as the page sends it without JavaScript: every control as shown, but for `edits`. */
  const submit = async (edits: Record<string, ReadonlyArray<string>>, feature = FEATURE) => {
    const html = await page(`/servers/${SERVER.id}`)
    const form = html.slice(html.indexOf(`id="${feature}-form"`))
    const shown = /name="shown" value="([^"]*)"/.exec(form)?.[1]?.replaceAll('&quot;', '"') ?? ''
    const body = new URLSearchParams({ feature, shown })
    for (const { name, held } of JSON.parse(shown) as Array<{ name: string; held: string[] }>) {
      for (const value of edits[name] ?? held) body.append(`setting:${name}`, value)
    }
    return request(`/servers/${SERVER.id}?/set`, {
      method: 'POST',
      headers: { ...(await signedIn()), origin: ORIGIN, accept: 'text/html' },
      body,
    })
  }
  const path = `servers/${SERVER.id}/bots/${FEATURE}`

  it('shows what is set, the defaults, and roles the person can’t give out as not theirs to choose', async () => {
    const html = await page(`/servers/${SERVER.id}`)
    expect(html).toMatch(/<option value="523456789012345680" selected[^>]*>Admin/)
    expect(html).toMatch(/name="setting:bots" value="on" checked/)
    expect(html).toMatch(/name="setting:delay" value="" placeholder="5"/)
    expect(html).toContain('Min level')
    expect(html).toContain('Turn on')
  })

  it('asks only for what the person changed, so a role above theirs stays', async () => {
    await submit({
      bots: [],
      delay: ['30'],
      greeting: [''],
      quiet: [GENERAL, QUIET],
      trusted: ['456789012345678901, 456789012345678902'],
    })
    expect(changes).toEqual([
      {
        path: `${path}/set`,
        body: {
          changes: {
            bots: false,
            delay: '30',
            greeting: null,
            quiet: [GENERAL, QUIET],
            trusted: ['456789012345678901', '456789012345678902'],
          },
        },
      },
    ])
  })

  it('turns a feature on as it is shown', async () => {
    await submit({}, `${BOT}/welcome/levels`)
    expect(changes).toEqual([
      { path: `servers/${SERVER.id}/bots/${BOT}/welcome/levels/set`, body: { changes: {} } },
    ])
  })

  it('says why a change was refused, and keeps the form as it was filled in', async () => {
    refusal = "@Admin isn't below your highest role, so you can't give it out."
    const response = await submit({ role: [GUEST], trusted: ['1 & 2'] })
    expect(response.status).toBe(422)
    const html = await response.text()
    expect(html).toContain("@Admin isn't below your highest role")
    expect(html).toContain('value="1 &amp; 2"')
    // Sent again, it still asks for nothing about the greeting the person never touched.
    expect(html).toContain('Hello</textarea>')
    expect(html).toContain(
      '{&quot;name&quot;:&quot;greeting&quot;,&quot;kind&quot;:&quot;text&quot;,&quot;held&quot;:[&quot;Hello&quot;]}',
    )
    expect(html).toMatch(/<option value="523456789012345679" selected[^>]*>Guest/)
  })
})
