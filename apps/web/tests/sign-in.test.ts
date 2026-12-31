import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unstable_readConfig } from 'wrangler'
import { COMMUNITY } from '../src/lib/site.ts'
import { AUTH_ORIGIN, cookiesOf, env, ORIGIN, request } from './server.ts'

const CLIENT_ID = 'registered-client'
const ACCESS_TOKEN = 'auth-server-access-token'
const SESSION = '__Host-textile_session'
const INVITE = 'q7Zt0eXhW3n-Lk5vB_2yRg'

/**
 * The auth server's registration and token endpoints, faked as `scripts/login.mjs` meets them. The token endpoint
 * accepts only the code it issued, with the verifier behind the challenge `/authorize` received. Any other request
 * fails. The site reaches it over the internet, or through the `AUTH` service binding when `binding` is set, as in
 * production; then nothing may go over the internet.
 */
function fakeAuthServer({
  binding = false,
  invite = { code: INVITE, state: 'open', letsIn: true },
} = {}) {
  const calls: Array<string> = []
  /** Everything it was sent but bodies, which nothing logs. */
  const logged: Array<string> = []
  /** The Cloudflare Access service token each call carried, as `id:secret`, or null. */
  const access: Array<string | null> = []
  /** How each call asked for redirects to be handled. */
  const redirects: Array<RequestRedirect | undefined> = []
  /** Whose address each call carried, or null. */
  const visitors: Array<string | null> = []
  let challenge: string | undefined
  /** Whether `/authorize` was told of an invite, so its code redeems only with one. */
  let invited = false
  const answer = async (input: Request | URL | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    calls.push(url.pathname)
    const headers = new Headers(init?.headers)
    logged.push(url.href, JSON.stringify([...headers]))
    const id = headers.get('cf-access-client-id')
    access.push(id === null ? null : `${id}:${headers.get('cf-access-client-secret')}`)
    redirects.push(init?.redirect)
    visitors.push(headers.get('cf-connecting-ip'))
    if (url.origin !== AUTH_ORIGIN) throw new Error(`Unexpected request to ${url}`)
    if (url.pathname === '/register') {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        redirect_uris: [`${ORIGIN}/auth/callback`],
        token_endpoint_auth_method: 'none',
      })
      return Response.json({ client_id: CLIENT_ID }, { status: 201 })
    }
    if (url.pathname === '/invite') {
      const code = new URLSearchParams(String(init?.body)).get('code')
      return Response.json({ state: code === invite.code ? invite.state : 'unknown' })
    }
    if (url.pathname === '/token') {
      const body = new URLSearchParams(String(init?.body))
      const verifier = body.get('code_verifier') ?? ''
      const bound =
        body.get('grant_type') === 'authorization_code' &&
        body.get('code') === 'the-code' &&
        body.get('client_id') === CLIENT_ID &&
        body.get('redirect_uri') === `${ORIGIN}/auth/callback` &&
        body.get('resource') === `${AUTH_ORIGIN}/mcp` &&
        createHash('sha256').update(verifier).digest('base64url') === challenge
      if (!bound) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      if (invited) {
        const taken = body.get('invite') === invite.code && invite.letsIn
        if (!taken) return Response.json({ error: 'access_denied' }, { status: 403 })
      }
      return Response.json({
        access_token: ACCESS_TOKEN,
        refresh_token: 'auth-server-refresh-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'mcp',
      })
    }
    return new Response(null, { status: 404 })
  }
  if (binding) {
    env.AUTH = { fetch: answer }
    vi.stubGlobal('fetch', (input: unknown) => {
      throw new Error(`Unexpected request over the internet to ${input}`)
    })
  } else vi.stubGlobal('fetch', answer)
  return {
    calls,
    logged,
    access,
    redirects,
    visitors,
    /** What the auth server's `/authorize` would remember from the browser's visit. */
    authorized: (location: URL) => {
      logged.push(location.href)
      invited = location.searchParams.has('invited')
      challenge = location.searchParams.get('code_challenge') ?? undefined
    },
  }
}

/** Starts signing in at /login, or `path`, as a browser does; returns where it was sent and the flow cookie. */
async function start(auth: ReturnType<typeof fakeAuthServer>, path = '/login') {
  const response = await request(path)
  expect(response.status).toBe(303)
  const authorize = new URL(response.headers.get('location') ?? '')
  auth.authorized(authorize)
  return { authorize, cookie: cookiesOf(response) }
}

/** The auth server's redirect back to the site, with the given answer. */
const callback = (cookie: string, params: Record<string, string>) =>
  request(`/auth/callback?${new URLSearchParams(params)}`, { headers: { cookie } })

const accessPage = async (cookie: string) =>
  (await request('/access', { headers: { cookie } })).text()

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete env.AUTH
  delete env.ACCESS_CLIENT_ID
  delete env.ACCESS_CLIENT_SECRET
  delete env.DASHBOARD
})

describe('Sign in through the auth server', () => {
  // Proves the auth Worker can tell the site's visitors apart, so one can't use up everyone's sign-ins.
  it('names its visitor to the auth server through the binding, and nobody over the internet', async () => {
    const visit = () => request('/login', { headers: { 'cf-connecting-ip': '203.0.113.7' } })
    const bound = fakeAuthServer({ binding: true })
    await visit()
    expect(bound.visitors).toEqual(['203.0.113.7'])
    delete env.AUTH
    const remote = fakeAuthServer()
    await visit()
    expect(remote.visitors).toEqual([null])
  })

  it('sends people to the auth server with a registered client, S256 PKCE, and the mcp scope and resource', async () => {
    const { authorize, cookie } = await start(fakeAuthServer())
    expect(authorize.origin + authorize.pathname).toBe(`${AUTH_ORIGIN}/authorize`)
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: `${ORIGIN}/auth/callback`,
      code_challenge_method: 'S256',
      scope: 'mcp',
      resource: `${AUTH_ORIGIN}/mcp`,
    })
    expect(authorize.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // The state and verifier wait sealed, so the cookie names neither.
    expect(cookie).toMatch(/^__Host-textile_oauth=/)
    expect(cookie).not.toContain(authorize.searchParams.get('state'))
  })

  it.each([
    ['over the internet', false],
    ['through its service binding', true],
  ])(
    'lets in whoever the auth server lets in, reached %s, keeping its token in a sealed cookie',
    async (_, binding) => {
      const auth = fakeAuthServer({ binding })
      const { authorize, cookie } = await start(auth)
      const response = await callback(cookie, {
        code: 'the-code',
        state: authorize.searchParams.get('state') ?? '',
        iss: AUTH_ORIGIN,
      })
      expect(response.status).toBe(303)
      expect(response.headers.get('location')).toBe('/access')
      const session = response.headers.getSetCookie().find((c) => c.startsWith(`${SESSION}=`))
      expect(session).toMatch(/HttpOnly/i)
      expect(session).toMatch(/Secure/i)
      expect(session).toMatch(/SameSite=Lax/i)
      expect(session).toMatch(/Max-Age=3600/i)
      expect(
        Buffer.from(session?.split(/[=;]/)[1] ?? '', 'base64url').toString('latin1'),
      ).not.toContain(ACCESS_TOKEN)
      const page = await accessPage(cookiesOf(response))
      expect(page).toContain("You're in")
      expect(page).toContain('href="/docs/connecting/"')
      expect(page).toContain('Sign out')
      expect(auth.calls).toEqual(['/register', '/token'])
      expect(auth.access).toEqual([null, null])
    },
  )

  it('takes someone signed in straight to the dashboard, where the site has one', async () => {
    env.DASHBOARD = 'on'
    const { authorize, cookie } = await start(fakeAuthServer())
    const response = await callback(cookie, {
      code: 'the-code',
      state: authorize.searchParams.get('state') ?? '',
      iss: AUTH_ORIGIN,
    })
    expect(response.headers.get('location')).toBe('/dashboard')
    const signedIn = { headers: { cookie: cookiesOf(response) } }
    expect((await request('/login', signedIn)).headers.get('location')).toBe('/dashboard')
    expect((await request('/access', signedIn)).headers.get('location')).toBe('/dashboard')
    expect(await (await request('/access?waitlist')).text()).toContain("You're on the waitlist")
  })

  // Staging's auth server is central behind Cloudflare Access, which admits the site by service token.
  it('sends the Access service token on every request to the auth server when one is set', async () => {
    env.ACCESS_CLIENT_ID = 'access-id'
    env.ACCESS_CLIENT_SECRET = 'access-secret'
    const auth = fakeAuthServer()
    const { authorize, cookie } = await start(auth)
    const response = await callback(cookie, {
      code: 'the-code',
      state: authorize.searchParams.get('state') ?? '',
      iss: AUTH_ORIGIN,
    })
    expect(response.headers.get('location')).toBe('/access')
    expect(auth.access).toEqual(['access-id:access-secret', 'access-id:access-secret'])
    // A redirect fails the request rather than carrying the token to another origin.
    expect(auth.redirects).toEqual(['manual', 'manual'])
  })

  // The auth server answers access_denied for its allowlist and for a cancelled sign-in alike, so neither may stick.
  it('keeps a denied or cancelled sign-in signed out and offers another attempt', async () => {
    const auth = fakeAuthServer()
    const { authorize, cookie } = await start(auth)
    const response = await callback(cookie, {
      error: 'access_denied',
      state: authorize.searchParams.get('state') ?? '',
      iss: AUTH_ORIGIN,
    })
    expect(response.headers.get('location')).toBe('/access?denied')
    expect(response.headers.getSetCookie().some((c) => c.startsWith(`${SESSION}=`))).toBe(false)
    const page = await (await request('/access?denied')).text()
    expect(page).toContain("You aren't signed in")
    expect(page).toContain('Join the Discord server')
    expect(page).toContain('href="/login"')
    expect(page).not.toContain("You're in")
    const again = await request('/login', { headers: { cookie: cookiesOf(response) } })
    expect(new URL(again.headers.get('location') ?? '').pathname).toBe('/authorize')
    expect(auth.calls).toEqual(['/register', '/register'])
  })

  it('tells someone the auth server turned away after adding them to the waitlist that they’re in the server', async () => {
    const { authorize, cookie } = await start(fakeAuthServer())
    const response = await callback(cookie, {
      error: 'access_denied',
      waitlist: 'joined',
      state: authorize.searchParams.get('state') ?? '',
      iss: AUTH_ORIGIN,
    })
    expect(response.headers.get('location')).toBe('/access?waitlist')
    const page = await (await request('/access?waitlist')).text()
    expect(page).toContain("You're on the waitlist")
    expect(page).toContain(`href="${COMMUNITY.server}"`)
    expect(page).not.toContain('Join the Discord server')
  })

  // The auth server sends these when Discord fails after the person authorized; its code, if any, never arrives.
  it.each([
    ['Discord was unavailable', { error: 'temporarily_unavailable' }],
    ['the auth server failed', { error: 'server_error' }],
    ['the code won’t redeem', { code: 'not-the-code' }],
  ])('tells someone whose sign-in didn’t finish because %s to try again', async (_, params) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { authorize, cookie } = await start(fakeAuthServer())
    const response = await callback(cookie, {
      ...params,
      state: authorize.searchParams.get('state') ?? '',
      iss: AUTH_ORIGIN,
    })
    expect(response.headers.get('location')).toBe('/access?failed')
    expect(response.headers.getSetCookie().some((c) => c.startsWith(`${SESSION}=`))).toBe(false)
    const page = await (await request('/access?failed')).text()
    expect(page).toContain("Sign-in didn't finish")
    expect(page).toContain('href="/login"')
    expect(page).not.toContain("You aren't signed in")
    // A code that won't redeem is the site's to report; the auth server logs its own errors. The code stays out.
    const logged = log.mock.calls.flat().join('\n')
    expect(logged).toBe(
      'code' in params ? 'Sign-in failed: the auth server did not redeem the code.' : '',
    )
  })

  it('tells someone to try again when the auth server can’t start their sign-in, and logs it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }))
    const response = await request('/login')
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/access?failed')
    expect(log).toHaveBeenCalledWith('Sign-in failed: the auth server did not register the client.')
  })

  // Proves a callback this browser didn't start, or that the auth server didn't send, signs nobody in and redeems nothing.
  it.each([
    ['a state this browser didn’t start', { state: 'forged', iss: AUTH_ORIGIN }],
    ['another issuer', { iss: 'https://evil.test' }],
  ])('refuses a callback with %s', async (_, params) => {
    const auth = fakeAuthServer()
    const { authorize, cookie } = await start(auth)
    const response = await callback(cookie, {
      code: 'the-code',
      state: authorize.searchParams.get('state') ?? '',
      ...params,
    })
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/access')
    expect(await accessPage(cookiesOf(response))).toContain('Sign in to Textile')
    expect(auth.calls).toEqual(['/register'])
  })

  it('treats a tampered session cookie as signed out', async () => {
    const auth = fakeAuthServer()
    const { authorize, cookie } = await start(auth)
    const response = await callback(cookie, {
      code: 'the-code',
      state: authorize.searchParams.get('state') ?? '',
      iss: AUTH_ORIGIN,
    })
    const value = cookiesOf(response).match(/__Host-textile_session=([^;]+)/)?.[1] ?? ''
    const middle = Math.floor(value.length / 2)
    const flipped = value[middle] === 'A' ? 'B' : 'A'
    const tampered = `${SESSION}=${value.slice(0, middle)}${flipped}${value.slice(middle + 1)}`
    expect(await accessPage(tampered)).toContain('Sign in to Textile')
  })

  // Proves no other host under the domain, such as the Activity host's agent-written pages, can set or shadow them:
  // browsers accept a `__Host-` cookie only when it is Secure, on `/`, and names no Domain.
  it('sets its sign-in cookies so that only this host can set them', async () => {
    const auth = fakeAuthServer()
    const started = await request('/login')
    const authorize = new URL(started.headers.get('location') ?? '')
    auth.authorized(authorize)
    const signedIn = await callback(cookiesOf(started), {
      code: 'the-code',
      state: authorize.searchParams.get('state') ?? '',
      iss: AUTH_ORIGIN,
    })

    const set = [...started.headers.getSetCookie(), ...signedIn.headers.getSetCookie()]
    const named = (name: string) => set.find((cookie) => cookie.startsWith(`${name}=`)) ?? ''
    for (const cookie of [named('__Host-textile_oauth'), named(SESSION)]) {
      expect(cookie).toMatch(/; Secure/i)
      expect(cookie).toMatch(/; Path=\/(;|$)/i)
      expect(cookie).not.toMatch(/; Domain=/i)
    }
  })

  describe('from an invite link', () => {
    const PAGE = `/invite/${INVITE}`
    /** Where the page's sign-in button and the header's link go. */
    const loginsIn = (html: string) =>
      [...html.matchAll(/href="(\/login[^"]*)"/g)].map(([, href]) => href)

    it('lets the person in with the invite, which no log can hold', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      env.DASHBOARD = 'on'
      const auth = fakeAuthServer()
      const opened = await request(PAGE)
      // The address is the invite, so the browser may not pass it on.
      expect(opened.headers.get('referrer-policy')).toBe('no-referrer')
      expect(opened.headers.get('cache-control')).toBe('private, no-store')
      const html = await opened.text()
      expect(html).toContain("You're invited to Textile")
      const logins = loginsIn(html)
      expect(new Set(logins)).toEqual(new Set([`/login?invite=${INVITE}`]))

      const { authorize, cookie } = await start(auth, logins[0])
      expect(cookie).not.toContain(INVITE)
      const response = await callback(cookie, {
        code: 'the-code',
        state: authorize.searchParams.get('state') ?? '',
        iss: AUTH_ORIGIN,
      })
      expect(response.headers.get('location')).toBe('/dashboard')
      expect(auth.calls).toEqual(['/invite', '/register', '/token'])
      expect([...auth.logged, ...log.mock.calls.flat()].join('\n')).not.toContain(INVITE)
    })

    // Someone who cancelled, or whom Discord failed, still has their invite, so they go on from it.
    it.each([
      ['they cancelled', { error: 'access_denied' }, PAGE, "You're invited to Textile"],
      ['Discord failed', { error: 'server_error' }, `${PAGE}?failed`, "Sign-in didn't finish"],
    ])('goes back to the invite when %s', async (_, params, destination, title) => {
      const { authorize, cookie } = await start(fakeAuthServer(), `/login?invite=${INVITE}`)
      const response = await callback(cookie, {
        ...params,
        state: authorize.searchParams.get('state') ?? '',
        iss: AUTH_ORIGIN,
      })
      expect(response.headers.get('location')).toBe(destination)
      const html = await (await request(destination)).text()
      expect(html).toContain(title)
      expect(new Set(loginsIn(html))).toEqual(new Set([`/login?invite=${INVITE}`]))
    })

    it.each([
      ['ran out while they signed in', 'used-up', 'This invite is used up'],
      ['can’t let this person in', 'open', "You can't join with an invite"],
    ])('says so when the invite %s, signing nobody in', async (_, state, title) => {
      const auth = fakeAuthServer({ invite: { code: INVITE, state, letsIn: false } })
      const { authorize, cookie } = await start(auth, `/login?invite=${INVITE}`)
      const response = await callback(cookie, {
        code: 'the-code',
        state: authorize.searchParams.get('state') ?? '',
        iss: AUTH_ORIGIN,
      })
      expect(response.headers.getSetCookie().some((c) => c.startsWith(`${SESSION}=`))).toBe(false)
      const destination = response.headers.get('location') ?? ''
      expect(await (await request(destination)).text()).toContain(title)
    })

    it.each([
      ['used-up', 'This invite is used up'],
      ['ended', 'This invite has ended'],
      ['stopped', 'This invite no longer works'],
      ['unknown', "This isn't an invite"],
    ])('says why a link is %s, and offers the waitlist', async (state, title) => {
      fakeAuthServer({ invite: { code: INVITE, state, letsIn: false } })
      const html = await (await request(PAGE)).text()
      expect(html).toContain(title)
      expect(html).toContain('Join the waitlist')
      expect(new Set(loginsIn(html))).toEqual(new Set(['/login']))
    })

    it('takes someone signed in to the dashboard, leaving the invite alone', async () => {
      env.DASHBOARD = 'on'
      const auth = fakeAuthServer()
      const { authorize, cookie } = await start(auth)
      const signedIn = await callback(cookie, {
        code: 'the-code',
        state: authorize.searchParams.get('state') ?? '',
        iss: AUTH_ORIGIN,
      })
      const opened = await request(PAGE, { headers: { cookie: cookiesOf(signedIn) } })
      expect(opened.headers.get('location')).toBe('/dashboard')
      expect(auth.calls).toEqual(['/register', '/token'])
    })

    // The invite may have been its last, spent on this very person before Discord failed.
    it('offers someone whose sign-in failed another try, not the waitlist, on a used-up link too', async () => {
      fakeAuthServer({ invite: { code: INVITE, state: 'used-up', letsIn: true } })
      const html = await (await request(`${PAGE}?failed`)).text()
      expect(html).toContain("Sign-in didn't finish")
      expect(html).not.toContain('waitlist')
      expect(html).not.toContain('still works')
      expect(new Set(loginsIn(html))).toEqual(new Set([`/login?invite=${INVITE}`]))
    })

    it.each([
      ['tried too many links', 429, async () => new Response(null, { status: 429 })],
      ['came while storage was down', 503, async () => new Response(null, { status: 503 })],
      ['came while the auth server was', 502, () => Promise.reject(new TypeError('fetch failed'))],
    ])('keeps the invite of someone who %s', async (_, status, answer) => {
      vi.stubGlobal('fetch', answer)
      const response = await request(PAGE)
      expect(response.status).toBe(status)
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      const html = await response.text()
      expect(html).toMatch(new RegExp(`href="${PAGE}"[^>]*>Try again<`))
      expect(new Set(loginsIn(html))).toEqual(new Set([`/login?invite=${INVITE}`]))
    })

    it.each(['production', 'staging'])('keeps no log of the requests on %s', (environment) => {
      const { observability } = unstable_readConfig({
        config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
        env: environment,
      })
      expect(observability?.logs?.invocation_logs).toBe(false)
    })
  })

  // A fetch to the site's own zone skips Worker routes for the zone's origin, so on Cloudflare sign-in needs the binding.
  it.each([
    ['production', 'textile-auth-production'],
    ['staging', 'textile-auth-staging'],
  ])('binds the auth Worker on %s, so sign-in reaches it directly', (environment, service) => {
    const config = unstable_readConfig({
      config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
      env: environment,
    })
    expect(config.services).toContainEqual({ binding: 'AUTH', service })
  })
})
