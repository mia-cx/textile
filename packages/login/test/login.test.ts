import { ConfigurationError } from '@textile/core'
import { ConfigProvider, Effect, Redacted } from 'effect'
import { decodeProtectedHeader, EncryptJWT, jwtDecrypt } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ClientGrant,
  communityConfig,
  createDiscordLogin,
  type LoginConfig,
  type WaitlistStore,
} from '../src/index.ts'
import {
  answerConsent,
  beginLogin,
  community,
  discordOAuth,
  finishLogin,
  grantOf,
  login,
  loginConfig,
  redeem,
  returnFromDiscord,
} from './fake-discord.ts'

/**
 * The sign-in as both of its hosts serve it: `fetch` answers the OAuth routes, as the auth server
 * does, and `status` is what `/mcp` makes of a bearer token, as central checks it.
 */
const signIn = (oauth: ReturnType<typeof discordOAuth>, config: Partial<LoginConfig> = {}) => {
  const issuer = createDiscordLogin({ ...loginConfig, ...config }, oauth.fetch)
  const check = (token?: string) =>
    issuer.authorize(
      new Request('https://relay.test/mcp', {
        method: 'POST',
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      }),
    )
  return {
    fetch: async (request: Request) =>
      (await issuer.fetch(request)) ?? new Response(null, { status: 404 }),
    check,
    /** `authorized`, or the status `/mcp` refuses the token with. */
    status: async (token?: string) => {
      const result = await check(token)
      return result instanceof Response ? result.status : 'authorized'
    },
  }
}

afterEach(() => vi.useRealTimers())

describe('Discord login', () => {
  it('advertises OAuth discovery and issues a relay token that carries no Discord credential', async () => {
    const oauth = discordOAuth()
    const server = signIn(oauth)
    const missing = await server.check()
    expect(missing instanceof Response && missing.status).toBe(401)
    expect(missing instanceof Response && missing.headers.get('www-authenticate')).toContain(
      'https://relay.test/.well-known/oauth-protected-resource/mcp',
    )
    expect(oauth.calls).toHaveLength(0)
    const resource = await server.fetch(
      new Request('https://relay.test/.well-known/oauth-protected-resource/mcp'),
    )
    expect(await resource.json()).toMatchObject({
      resource: 'https://relay.test/mcp',
      authorization_servers: ['https://relay.test'],
    })
    const issuer = await server.fetch(
      new Request('https://relay.test/.well-known/oauth-authorization-server'),
    )
    expect(await issuer.json()).toMatchObject({
      issuer: 'https://relay.test',
      authorization_endpoint: 'https://relay.test/authorize',
      token_endpoint: 'https://relay.test/token',
      registration_endpoint: 'https://relay.test/register',
    })
    const { tokens, discordUrl, params } = await login(server)
    expect(discordUrl.searchParams.get('scope')).toBe('identify')
    expect(discordUrl.searchParams.get('code_challenge_method')).toBe('S256')
    expect(discordUrl.searchParams.get('redirect_uri')).toBe(
      'https://relay.test/auth/discord/callback',
    )
    expect(tokens.access_token).not.toContain('private-')
    expect(params.code).not.toContain('private-')
    const accepted = await server.check(tokens.access_token)
    expect(accepted).not.toBeInstanceOf(Response)
    expect(accepted instanceof Response || accepted.extra?.discordUserId).toBe('234567890123456789')
  })

  it('rechecks Discord identity and revocation on every request without confusing outages with logout', async () => {
    const oauth = discordOAuth()
    const server = signIn(oauth)
    const { tokens } = await login(server)
    const before = oauth.calls.length
    expect(await server.status(tokens.access_token)).toBe('authorized')
    expect(await server.status(tokens.access_token)).toBe('authorized')
    expect(oauth.calls.length - before).toBe(2)
    oauth.state.revoked = true
    expect(await server.status(tokens.access_token)).toBe(401)
    oauth.state.revoked = false
    oauth.state.applicationId = '999999999999999999'
    expect(await server.status(tokens.access_token)).toBe(401)
    oauth.state.applicationId = loginConfig.clientId
    oauth.state.userId = '999999999999999999'
    expect(await server.status(tokens.access_token)).toBe(401)
    oauth.state.userId = '234567890123456789'
    oauth.state.status = 503
    expect(await server.status(tokens.access_token)).toBe(502)
    oauth.state.status = 429
    const limited = await server.check(tokens.access_token)
    expect(limited instanceof Response && limited.status).toBe(429)
    expect(limited instanceof Response && limited.headers.get('retry-after')).toBe('1')
    expect(limited instanceof Response && limited.headers.get('www-authenticate')).toBeNull()
    oauth.state.status = 200
    const tampered = `${tokens.access_token.slice(0, -10)}abcdefghij`
    expect(await server.status(tampered)).toBe(401)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 8 * 24 * 3600_000)
    expect(await server.status(tokens.access_token)).toBe(401)
  })

  it('allows listed humans and denies unlisted humans at login and on previously issued credentials', async () => {
    const oauth = discordOAuth()
    const unrestricted = signIn(oauth)
    const { tokens } = await login(unrestricted)
    const restricted = signIn(oauth, { allowedUserIds: ['345678901234567890'] })
    const denied = await restricted.check(tokens.access_token)
    expect(denied instanceof Response && denied.status).toBe(403)
    expect(denied instanceof Response && (await denied.json())).toMatchObject({
      error: 'access_denied',
    })
    expect(denied instanceof Response && denied.headers.get('www-authenticate')).toBeNull()

    const started = await beginLogin(restricted)
    const finished = await finishLogin(restricted, started)
    expect(finished.destination.searchParams.get('error')).toBe('access_denied')
    expect(finished.destination.searchParams.has('code')).toBe(false)

    oauth.state.userId = '345678901234567890'
    const accepted = await login(restricted)
    expect(await restricted.status(accepted.tokens.access_token)).toBe('authorized')

    const empty = signIn(oauth, { allowedUserIds: [] })
    expect(await empty.status(accepted.tokens.access_token)).toBe(403)
  })

  it('rotates refresh credentials through Discord and rejects replayed ones', async () => {
    const oauth = discordOAuth()
    const server = signIn(oauth)
    const metadata = await server.fetch(
      new Request('https://relay.test/.well-known/oauth-authorization-server'),
    )
    expect((await metadata.json()).grant_types_supported).toContain('refresh_token')
    const { tokens, clientId } = await login(server)
    const refresh = (refresh_token: string) =>
      redeem(server, {
        grant_type: 'refresh_token',
        refresh_token,
        client_id: clientId,
        resource: 'https://relay.test/mcp',
      })
    const rotated = await refresh(tokens.refresh_token)
    expect(rotated.status).toBe(200)
    const next = await rotated.json()
    expect(next.refresh_token).not.toBe(tokens.refresh_token)
    expect(JSON.stringify(next)).not.toContain('private-')
    expect(await server.status(tokens.access_token)).toBe(401)
    expect(await server.status(next.access_token)).toBe('authorized')
    const replayed = await refresh(tokens.refresh_token)
    expect(replayed.status).toBe(400)
    const body = await replayed.text()
    expect(JSON.parse(body).error).toBe('invalid_grant')
    expect(body).not.toContain('private-')
    // A thief's failed replay does not sign the owner out.
    expect((await refresh(next.refresh_token)).status).toBe(200)
  })

  it('keeps a login through a Discord outage, whenever in the refresh it starts', async () => {
    const oauth = discordOAuth()
    /** The Discord endpoint that can't be reached now. */
    let down = 'none'
    const server = signIn({
      ...oauth,
      fetch: async (input, init) => {
        if (String(input).endsWith(down)) throw new TypeError('fetch failed')
        return oauth.fetch(input, init)
      },
    })
    const { params } = await finishLogin(server, await beginLogin(server))
    // Discord fails once it has rotated its token, for the code and for the refresh token alike.
    down = '/oauth2/@me'
    const redeemed = await redeem(server, params)
    expect(redeemed.status).toBe(200)
    const refresh = async (refresh_token: string) =>
      redeem(server, { ...params, grant_type: 'refresh_token', refresh_token })
    const refreshed = await refresh((await redeemed.json()).refresh_token)
    expect(refreshed.status).toBe(200)
    const tokens = await refreshed.json()

    // It fails before that: the client may try again with the same token.
    down = '/oauth2/token'
    const unanswered = await refresh(tokens.refresh_token)
    expect(unanswered.status).toBe(502)
    expect(await unanswered.json()).toEqual({ error: 'temporarily_unavailable' })
    down = 'none'
    expect(await server.status(tokens.access_token)).toBe('authorized')
    expect((await refresh(tokens.refresh_token)).status).toBe(200)
  })

  it('binds refresh to its client, resource and allowlist, and outlives the client registration', async () => {
    const oauth = discordOAuth()
    const server = signIn(oauth)
    const { tokens, clientId } = await login(server)
    const another = await beginLogin(server)
    const params = {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: 'https://relay.test/mcp',
    }
    const before = oauth.calls.length
    for (const overrides of [
      { client_id: another.clientId },
      { resource: 'https://another-relay.test/mcp' },
      { refresh_token: tokens.access_token },
    ])
      expect((await redeem(server, { ...params, ...overrides })).status).toBe(400)
    expect(oauth.calls.length).toBe(before)

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 20 * 24 * 3600_000)
    const first = await redeem(server, params)
    expect(first.status).toBe(200)
    // The registration from sign-in expires on day 30.
    vi.setSystemTime(Date.now() + 15 * 24 * 3600_000)
    const second = await redeem(server, {
      ...params,
      refresh_token: (await first.json()).refresh_token,
    })
    expect(second.status).toBe(200)

    const restricted = signIn(oauth, { allowedUserIds: ['345678901234567890'] })
    const denied = await redeem(restricted, {
      ...params,
      refresh_token: (await second.json()).refresh_token,
    })
    expect(denied.status).toBe(400)
    expect(await denied.json()).toMatchObject({ error: 'invalid_grant' })
  })

  it('rejects malformed allowlist configuration instead of starting with unrestricted access', () => {
    expect(() => signIn(discordOAuth(), { allowedUserIds: ['not-a-discord-user-id'] })).toThrow(
      'DISCORD_OAUTH_ALLOWED_USER_IDS',
    )
  })

  it('binds authorization codes to PKCE, client, redirect and resource, single-use across replicas', async () => {
    const oauth = discordOAuth()
    const server = signIn(oauth)
    const started = await beginLogin(server)
    const { params } = await finishLogin(server, started)
    const another = await beginLogin(server)
    for (const overrides of [
      { code_verifier: 'x'.repeat(43) },
      { client_id: another.clientId },
      { redirect_uri: 'https://attacker.test/callback' },
      { resource: 'https://another-relay.test/mcp' },
      { code: started.clientId },
    ])
      expect((await redeem(server, { ...params, ...overrides })).status).toBe(400)
    // Another replica, or this one after a restart, redeems the code; the first replica then
    // refuses it, because Discord rejects the refresh token the code already spent.
    const replica = signIn(oauth)
    expect((await redeem(replica, params)).status).toBe(200)
    const replayed = await redeem(server, params)
    expect(replayed.status).toBe(400)
    expect(await replayed.text()).not.toContain('private-')
    const later = await finishLogin(server, another)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    expect((await redeem(server, later.params)).status).toBe(400)
  })

  it('gives the site its code straight from Discord’s callback, bound to its PKCE challenge', async () => {
    const server = signIn(discordOAuth())
    const started = await beginLogin(
      server,
      'https://relay.test',
      'https://relay.test/auth/callback',
    )
    // The site lists the person's servers, which no other client's sign-in asks Discord for.
    expect(started.discordUrl.searchParams.get('scope')).toBe('identify guilds')
    const { response } = await returnFromDiscord(server, started)
    expect(response.status).toBe(302)
    const destination = new URL(response.headers.get('location') ?? '')
    expect(`${destination.origin}${destination.pathname}`).toBe('https://relay.test/auth/callback')
    expect(destination.searchParams.get('state')).toBe('client-state')
    const params = {
      grant_type: 'authorization_code',
      code: destination.searchParams.get('code') ?? '',
      code_verifier: started.verifier,
      client_id: started.clientId,
      redirect_uri: started.redirect,
      resource: 'https://relay.test/mcp',
    }
    expect((await redeem(server, { ...params, code_verifier: 'x'.repeat(43) })).status).toBe(400)
    expect((await redeem(server, params)).status).toBe(200)
  })

  it('issues a third-party client no code until the person connects it, after Discord', async () => {
    const server = signIn(discordOAuth())
    const started = await beginLogin(server)
    // Earlier versions opened only `flow` state, which they sealed after consent; a rollback must
    // refuse this pre-consent state rather than issue a code.
    expect(decodeProtectedHeader(started.discordUrl.searchParams.get('state') ?? '').typ).toBe(
      'discord-mcp-prompt+jwt',
    )
    const { response } = await returnFromDiscord(server, started)
    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    const html = await response.text()
    expect(html).toContain('Connect Test MCP client to Textile?')
    expect(html).toContain('Test Person')
    expect(html).toContain('http://127.0.0.1:45678')
    expect(html).not.toContain('discord-mcp')
    const grant = grantOf(html)

    // Forged answers: another browser, another site, or a grant that isn't this server's.
    for (const forged of [
      answerConsent(server, started, grant, 'allow', { origin: started.origin }),
      answerConsent(server, started, grant, 'allow', {
        cookie: 'wrong=nonce',
        origin: started.origin,
      }),
      answerConsent(server, started, grant, 'allow', {
        cookie: started.cookie,
        origin: 'https://attacker.test',
      }),
      answerConsent(server, started, `${grant.slice(0, -10)}abcdefghij`, 'allow'),
      answerConsent(server, started, started.discordUrl.searchParams.get('state') ?? '', 'allow'),
    ])
      expect((await forged).status).toBe(400)

    const connected = await answerConsent(server, started, grant, 'allow')
    expect(connected.status).toBe(302)
    const destination = new URL(connected.headers.get('location') ?? '')
    expect(destination.searchParams.get('state')).toBe('client-state')
    const params = {
      grant_type: 'authorization_code',
      code: destination.searchParams.get('code') ?? '',
      code_verifier: started.verifier,
      client_id: started.clientId,
      redirect_uri: started.redirect,
      resource: 'https://relay.test/mcp',
    }
    expect((await redeem(server, params)).status).toBe(200)
    // A replayed answer mints another code, but Discord already rotated the refresh token it holds.
    const replayed = await answerConsent(server, started, grant, 'allow')
    const again = new URL(replayed.headers.get('location') ?? '').searchParams.get('code') ?? ''
    expect((await redeem(server, { ...params, code: again })).status).toBe(400)
  })

  it('returns access_denied to a third-party client the person cancels', async () => {
    const server = signIn(discordOAuth())
    const started = await beginLogin(server)
    const { response } = await returnFromDiscord(server, started)
    const cancelled = await answerConsent(server, started, grantOf(await response.text()), 'deny')
    expect(cancelled.status).toBe(302)
    const destination = new URL(cancelled.headers.get('location') ?? '')
    expect(destination.searchParams.get('error')).toBe('access_denied')
    expect(destination.searchParams.get('state')).toBe('client-state')
    expect(destination.searchParams.has('code')).toBe(false)
  })

  it('rejects unsafe redirects, foreign callback issuers, other browsers and oversized bodies', async () => {
    const oauth = discordOAuth()
    const server = signIn(oauth)
    const started = await beginLogin(server)
    const callback = new URL('https://relay.test/auth/discord/callback')
    callback.search = new URLSearchParams({
      state: started.discordUrl.searchParams.get('state') ?? '',
      code: 'code',
      iss: 'https://attacker.test',
    }).toString()
    expect(
      (await server.fetch(new Request(callback, { headers: { cookie: started.cookie } }))).status,
    ).toBe(400)
    callback.searchParams.set('iss', 'https://discord.com')
    expect((await server.fetch(new Request(callback))).status).toBe(400)
    for (const redirect of ['https://attacker.test/callback', 'http://remote.test/callback']) {
      const authorize = new URL(started.authorize)
      authorize.searchParams.set('redirect_uri', redirect)
      expect((await server.fetch(new Request(authorize))).status).toBe(400)
    }
    expect(oauth.calls).toHaveLength(0)
    // A valid registration padded with JSON whitespace: the size alone decides.
    const registration = JSON.stringify({ redirect_uris: ['https://client.test/callback'] })
    const register = (bytes: number) =>
      server.fetch(
        new Request('https://relay.test/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: registration + ' '.repeat(bytes - registration.length),
        }),
      )
    expect((await register(16_384)).status).toBe(201)
    expect((await register(16_385)).status).toBe(400)
  })
})

describe('Redirects on Textile’s own hosts', () => {
  const ACTIVITIES = 'activities.test'
  const register = (server: ReturnType<typeof signIn>, redirect: string) =>
    server.fetch(
      new Request('https://relay.test/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirect] }),
      }),
    )

  it.each([
    ['https://relay.test/workflows/1/name', 'a path on the site'],
    ['https://relay.test/auth/callback/more', 'a path below the site’s callback'],
    ['https://relay.test:8443/auth/callback', 'another port'],
    ['https://relay.test./auth/callback', 'the host with a trailing dot'],
    ['https://www.relay.test/auth/callback', 'a host below the site’s'],
    [`https://${ACTIVITIES}/1/name`, 'the Activities’ host'],
  ])('refuses %s at registration, and from a client that had it before: %s', async (redirect) => {
    const server = signIn(discordOAuth(), { activityHost: ACTIVITIES })
    expect((await register(server, redirect)).status).toBe(400)

    // A registration as this server sealed it before it refused such redirects.
    const { clientId, authorize } = await beginLogin(server)
    const key = Buffer.from(Redacted.value(loginConfig.encryptionKey), 'base64')
    const { payload } = await jwtDecrypt(clientId, key)
    const earlier = await new EncryptJWT({ ...payload, redirects: [redirect] })
      .setProtectedHeader({ ...decodeProtectedHeader(clientId), alg: 'dir', enc: 'A256GCM' })
      .encrypt(key)
    authorize.searchParams.set('client_id', earlier)
    authorize.searchParams.set('redirect_uri', redirect)
    expect((await server.fetch(new Request(authorize))).status).toBe(400)
  })

  it('accepts the site’s own callback, and a client on another host with a similar name', async () => {
    const server = signIn(discordOAuth(), { activityHost: ACTIVITIES })
    for (const redirect of [
      'https://relay.test/auth/callback',
      'https://myrelay.test/callback',
      'http://127.0.0.1:45678/callback',
    ])
      expect((await register(server, redirect)).status).toBe(201)
  })
})

describe('Client grants', () => {
  /** A grant store in memory, which can be down, and what it recorded. */
  const grantStore = () => {
    const recorded: Array<ClientGrant> = []
    const state = { down: false }
    const up = () => {
      if (state.down) throw new Error('Storage is down')
    }
    return {
      state,
      recorded,
      store: {
        create: async (grant: ClientGrant) => {
          up()
          recorded.push(grant)
        },
        use: async (id: string, userId: string) => {
          up()
          return recorded.some((grant) => grant.id === id && grant.userId === userId)
        },
      },
    }
  }
  const refresh = (
    server: ReturnType<typeof signIn>,
    { clientId, tokens }: Awaited<ReturnType<typeof login>>,
    refreshToken = tokens.refresh_token,
  ) =>
    redeem(server, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      resource: 'https://relay.test/mcp',
    })

  it('refuses a credential from before client grants, access and refresh alike, as signed out', async () => {
    const server = signIn(discordOAuth(), { grants: grantStore().store })
    const signedIn = await login(server)
    /** `token` as a login from before client grants sealed it: the same claims, but no grant's ID. */
    const legacy = async (token: string) => {
      const key = Buffer.from(Redacted.value(loginConfig.encryptionKey), 'base64')
      const { payload, protectedHeader } = await jwtDecrypt(token, key)
      const { grantId, ...claims } = payload
      expect(grantId).toEqual(expect.any(String))
      return new EncryptJWT(claims).setProtectedHeader(protectedHeader).encrypt(key)
    }
    expect(await server.status(signedIn.tokens.access_token)).toBe('authorized')
    const refused = await server.check(await legacy(signedIn.tokens.access_token))
    // The challenge is what has an MCP client sign in again.
    expect(refused instanceof Response && refused.status).toBe(401)
    expect(refused instanceof Response && refused.headers.get('www-authenticate')).toContain(
      'invalid_token',
    )
    const refreshed = await refresh(server, signedIn, await legacy(signedIn.tokens.refresh_token))
    expect(refreshed.status).toBe(400)
    expect(await refreshed.json()).toMatchObject({ error: 'invalid_grant' })
  })

  it('answers 503 to retry while grants can’t be read, spending no credential', async () => {
    const { state, store } = grantStore()
    const server = signIn(discordOAuth(), { grants: store, log: () => {} })
    const signedIn = await login(server)
    const { params } = await finishLogin(server, await beginLogin(server))

    state.down = true
    const checked = await server.check(signedIn.tokens.access_token)
    for (const response of [
      checked,
      await refresh(server, signedIn),
      await redeem(server, params),
    ]) {
      if (!(response instanceof Response)) throw new Error('Let in without checking its grant')
      expect(response.status).toBe(503)
      expect(response.headers.get('retry-after')).toBe('1')
      expect(response.headers.get('www-authenticate')).toBeNull()
    }
    // Connecting then fails at the client, which can start over, rather than with no grant recorded.
    const { destination } = await finishLogin(server, await beginLogin(server))
    expect(destination.searchParams.get('error')).toBe('temporarily_unavailable')

    state.down = false
    expect(await server.status(signedIn.tokens.access_token)).toBe('authorized')
    expect((await refresh(server, signedIn)).status).toBe(200)
    expect((await redeem(server, params)).status).toBe(200)
  })

  it('keeps a client’s name to one line, without characters that hide or reorder text', async () => {
    const { recorded, store } = grantStore()
    const server = signIn(discordOAuth(), { grants: store })
    for (const name of ['Claude\n\u202e  Code\u200b', ' \u200b '])
      await finishLogin(server, await beginLogin(server, undefined, undefined, name))
    expect(recorded.map(({ clientName }) => clientName)).toEqual(['Claude Code', 'MCP client'])
  })

  describe('with the person’s bots to choose from', () => {
    const FIRST = { id: '345678901234567890', name: 'First' }
    const SECOND = { id: '345678901234567891', name: '<i>Second</i>' }
    const TOKEN = 'private-bot-token'
    /** A server whose person manages `bots`, and whose `add` takes `TOKEN` as the second bot's. */
    const consenting = async (bots: ReadonlyArray<typeof FIRST>) => {
      const { recorded, store } = grantStore()
      const added: Array<string> = []
      const server = signIn(discordOAuth(), {
        grants: store,
        log: () => {},
        bots: {
          of: async () => bots,
          add: async (_, token) => {
            added.push(token)
            return token === TOKEN ? { bot: SECOND } : { refused: 'Discord refused that token.' }
          },
        },
      })
      const started = await beginLogin(server)
      const html = await (await returnFromDiscord(server, started)).response.text()
      const answer = (
        page: string,
        decision: 'allow' | 'add',
        fields: Parameters<typeof answerConsent>[5],
      ) => answerConsent(server, started, grantOf(page), decision, undefined, fields)
      return { html, answer, recorded, added }
    }
    /** The bots `html` offers, and whether each is ticked. */
    const offeredIn = (html: string) =>
      [...html.matchAll(/name="bot" value="(\d+)"( checked)?/g)].map(([, id, ticked]) => [
        id,
        ticked !== undefined,
      ])

    it('grants the ones they ticked, and no bot the page didn’t show', async () => {
      const { html, answer, recorded } = await consenting([FIRST, SECOND])
      expect(offeredIn(html)).toEqual([
        [FIRST.id, false],
        [SECOND.id, false],
      ])
      expect(html).not.toContain('<i>')
      const unseen = await answer(html, 'allow', { bots: [FIRST.id, '345678901234567892'] })
      expect(unseen.status).toBe(400)
      expect(recorded).toEqual([])
      expect((await answer(html, 'allow', { bots: [SECOND.id, SECOND.id] })).status).toBe(302)
      expect(recorded.map(({ bots }) => bots)).toEqual([[SECOND.id]])
    })

    it('leaves an only bot for them to tick', async () => {
      const { html, answer, recorded } = await consenting([FIRST])
      expect(offeredIn(html)).toEqual([[FIRST.id, false]])
      expect((await answer(html, 'allow', {})).status).toBe(302)
      expect(recorded.map(({ bots }) => bots)).toEqual([[]])
    })

    it('adds a bot by its token without losing the sign-in, and never shows the token', async () => {
      const { html, answer, recorded, added } = await consenting([])
      expect(offeredIn(html)).toEqual([])
      const refused = await (await answer(html, 'add', { token: 'private-wrong' })).text()
      expect(refused).toContain('Discord refused that token.')
      expect(refused).not.toContain('private-')
      // Connect with a token still in the field adds that bot first, rather than dropping it.
      const page = await (await answer(refused, 'allow', { token: ` ${TOKEN} ` })).text()
      expect(added).toEqual(['private-wrong', TOKEN])
      expect(recorded).toEqual([])
      expect(offeredIn(page)).toEqual([[SECOND.id, true]])
      expect(page).not.toContain('private-')
      expect((await answer(page, 'allow', { bots: [SECOND.id] })).status).toBe(302)
      expect(recorded.map(({ bots }) => bots)).toEqual([[SECOND.id]])
    })

    it('keeps what they ticked while they add another', async () => {
      const { html, answer } = await consenting([FIRST])
      for (const [token, offered] of [
        ['', [[FIRST.id, true]]],
        [
          TOKEN,
          [
            [FIRST.id, true],
            [SECOND.id, true],
          ],
        ],
      ] as const) {
        const page = await (await answer(html, 'add', { bots: [FIRST.id], token })).text()
        expect(offeredIn(page)).toEqual(offered)
      }
    })
  })
})

describe('Joining the waitlist at sign-in', () => {
  const WAITLIST = community.waitlistRoleId
  const PERSON = '234567890123456789'
  const withCommunity = (
    allowedUserIds?: ReadonlyArray<string>,
    defaultRoleIds: ReadonlyArray<string> = [],
  ) => {
    const oauth = discordOAuth()
    oauth.state.scope = 'identify guilds.join'
    const log = vi.fn<(message: string) => void>()
    const server = signIn(oauth, {
      community: { ...community, defaultRoleIds },
      log,
      ...(allowedUserIds === undefined ? {} : { allowedUserIds }),
    })
    return { oauth, log, server }
  }
  const guildCalls = (oauth: ReturnType<typeof discordOAuth>) =>
    oauth.calls.filter((call) => call.path.includes('/guilds/')).map((call) => call.path)
  const member = `/api/v10/guilds/${community.guildId}/members/${PERSON}`
  // The server's divider roles, which everyone gets.
  const DEFAULTS = ['678901234567890123', '789012345678901234']
  const roleSets = [
    { roles: 'the Waitlist role', defaultRoleIds: [] },
    { roles: 'the Waitlist and default roles', defaultRoleIds: DEFAULTS },
  ]

  it.each(roleSets)(
    'asks for guilds.join and adds a new member to the server with $roles',
    async ({ defaultRoleIds }) => {
      const { oauth, server } = withCommunity(undefined, defaultRoleIds)
      const { discordUrl, tokens } = await login(server)
      expect(discordUrl.searchParams.get('scope')).toBe('identify guilds.join')
      expect(oauth.members.get(PERSON)).toEqual(new Set([WAITLIST, ...defaultRoleIds]))
      // Only the Waitlist role rides on the join; each default role follows on its own, so one
      // Discord refuses can't fail the join.
      expect(guildCalls(oauth)).toEqual([
        member,
        ...defaultRoleIds.map((role) => `${member}/roles/${role}`),
      ])
      expect(await server.status(tokens.access_token)).toBe('authorized')
    },
  )

  it.each(roleSets)('gives someone already in the server $roles', async ({ defaultRoleIds }) => {
    const { oauth, server } = withCommunity(undefined, defaultRoleIds)
    oauth.members.set(PERSON, new Set())
    await login(server)
    expect(oauth.members.get(PERSON)).toEqual(new Set([WAITLIST, ...defaultRoleIds]))
    expect(guildCalls(oauth)).toEqual([
      member,
      ...[WAITLIST, ...defaultRoleIds].map((role) => `${member}/roles/${role}`),
    ])
  })

  it('still counts someone as on the waitlist when a default role is refused', async () => {
    const { oauth, log, server } = withCommunity(['345678901234567890'], DEFAULTS)
    oauth.members.set(PERSON, new Set())
    oauth.state.guildReplies.push(
      new Response(null, { status: 204 }), // already in the server
      new Response(null, { status: 204 }), // the Waitlist role
      Response.json({ message: 'Missing Permissions', code: 50013 }, { status: 403 }),
    )
    const site = await beginLogin(server, 'https://relay.test', 'https://relay.test/auth/callback')
    const { response } = await returnFromDiscord(server, site)
    const destination = new URL(response.headers.get('location') ?? '')
    expect(destination.searchParams.get('error')).toBe('access_denied')
    expect(destination.searchParams.get('waitlist')).toBe('joined')
    expect(oauth.members.get(PERSON)).toEqual(new Set([WAITLIST]))
    expect(log.mock.calls.join('\n')).toContain('not all of its default roles')
  })

  it('signs in an allowed person when they can’t be added, and logs why without credentials', async () => {
    const { oauth, log, server } = withCommunity([PERSON])
    oauth.state.guildStatus = 403
    const { tokens } = await login(server)
    expect(await server.status(tokens.access_token)).toBe('authorized')
    expect(oauth.members.size).toBe(0)
    const logged = log.mock.calls.join('\n')
    expect(logged).toContain(PERSON)
    expect(logged).toContain('Missing Permissions')
    expect(logged).not.toContain('private-')

    // A grant without guilds.join is never sent to Discord to join with.
    oauth.state.scope = 'identify'
    oauth.state.guildStatus = 200
    const before = guildCalls(oauth).length
    await login(server)
    expect(guildCalls(oauth)).toHaveLength(before)
  })

  // Discord's shared-resource limits can ask for a retry well after the bucket resets.
  it('gives up on the join at its deadline, so a slow Discord can’t hold up sign-in', async () => {
    const { oauth, log, server } = withCommunity([PERSON])
    oauth.state.guildReplies.push(
      Response.json(
        { message: 'You are being rate limited.', retry_after: 8, global: false },
        {
          status: 429,
          headers: {
            'retry-after': '8',
            'x-ratelimit-scope': 'shared',
            'x-ratelimit-limit': '2',
            'x-ratelimit-remaining': '1',
            'x-ratelimit-reset-after': '1',
          },
        },
      ),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const signingIn = login(server)
    await vi.waitFor(() => expect(guildCalls(oauth)).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(5_000)
    const { tokens } = await signingIn
    expect(await server.status(tokens.access_token)).toBe('authorized')
    expect(log.mock.calls.join('\n')).toContain(PERSON)
    expect(oauth.members.size).toBe(0)
  })

  it('turns away a person who isn’t allowed, telling their client they joined the waitlist', async () => {
    const { oauth, server } = withCommunity(['345678901234567890'])
    const finished = await finishLogin(server, await beginLogin(server))
    expect(finished.destination.searchParams.get('error')).toBe('access_denied')
    expect(finished.destination.searchParams.get('waitlist')).toBe('joined')
    expect(finished.destination.searchParams.has('code')).toBe(false)
    expect(oauth.members.get(PERSON)).toEqual(new Set([WAITLIST]))

    // Only a join that worked says so.
    oauth.state.guildStatus = 403
    const failed = await finishLogin(server, await beginLogin(server))
    expect(failed.destination.searchParams.get('error')).toBe('access_denied')
    expect(failed.destination.searchParams.has('waitlist')).toBe(false)
  })

  it('tells a person turned away from a third-party client whether they’re on the waitlist', async () => {
    const { oauth, server } = withCommunity(['345678901234567890'])
    const joined = (await returnFromDiscord(server, await beginLogin(server))).response
    expect(joined.status).toBe(200)
    const waitlist = await joined.text()
    expect(waitlist).toContain("You're on the waitlist")
    expect(waitlist).toContain(`href="https://discord.com/channels/${community.guildId}"`)
    expect(grantOf(waitlist)).toBe('')

    // Discord refusing the second join doesn't take them off the waitlist the first one put them on.
    oauth.state.guildStatus = 403
    const notJoined = (await returnFromDiscord(server, await beginLogin(server))).response
    const unconfirmed = await notJoined.text()
    expect(unconfirmed).toContain("couldn't confirm your place on the waitlist")
    expect(unconfirmed).not.toContain('Join the waitlist')
    // They may not be in the server at all, so it offers no server link, only the way back to retry.
    expect(unconfirmed).not.toContain('discord.com/channels')
    expect(unconfirmed).toContain('Back to Test MCP client')

    // The site's own sign-in says so on its access page instead.
    oauth.state.guildStatus = 200
    const site = await beginLogin(server, 'https://relay.test', 'https://relay.test/auth/callback')
    const fromSite = (await returnFromDiscord(server, site)).response
    expect(fromSite.status).toBe(302)
    const destination = new URL(fromSite.headers.get('location') ?? '')
    expect(destination.searchParams.get('error')).toBe('access_denied')
    expect(destination.searchParams.get('waitlist')).toBe('joined')
  })

  it('offers only the way back when no community server makes a waitlist to join', async () => {
    const server = signIn(discordOAuth(), { allowedUserIds: ['345678901234567890'] })
    const { response } = await returnFromDiscord(server, await beginLogin(server))
    const page = await response.text()
    expect(page).toContain("You don't have access yet")
    expect(page).not.toContain('waitlist')
    expect(page).toContain('Back to Test MCP client')
  })

  it('asks for no email and reads no profile without a waitlist store', async () => {
    const { oauth, server } = withCommunity()
    const { discordUrl } = await login(server)
    expect(discordUrl.searchParams.get('scope')).toBe('identify guilds.join')
    expect(oauth.calls.some((call) => call.path.endsWith('/users/@me'))).toBe(false)
  })

  it('saves everyone who signs in to the waitlist store, turned away or not', async () => {
    const oauth = discordOAuth()
    oauth.state.scope = 'identify email'
    const store = vi.fn<WaitlistStore>(async () => {})
    const server = signIn(oauth, { allowedUserIds: [PERSON], waitlistStore: store })
    const { discordUrl } = await login(server)
    expect(discordUrl.searchParams.get('scope')).toBe('identify email')
    oauth.state.userId = '345678901234567890'
    oauth.state.email = null
    const denied = await finishLogin(server, await beginLogin(server))
    expect(denied.destination.searchParams.get('error')).toBe('access_denied')
    expect(store.mock.calls).toEqual([
      [PERSON, 'private-person@example.test'],
      ['345678901234567890', null],
    ])
  })

  it('sends the person back to the client when Discord fails after the callback checks out', async () => {
    const oauth = discordOAuth()
    const server = signIn(oauth, { allowedUserIds: [PERSON] })
    const started = await beginLogin(server)
    oauth.state.status = 503
    const { response } = await returnFromDiscord(server, started)
    expect(response.status).toBe(302)
    const destination = new URL(response.headers.get('location') ?? '')
    expect(destination.searchParams.get('error')).toBe('temporarily_unavailable')
    expect(destination.searchParams.get('state')).toBe('client-state')
  })

  it('saves the person without an email Discord says they never verified', async () => {
    const oauth = discordOAuth()
    oauth.state.scope = 'identify email'
    oauth.state.verified = false
    const store = vi.fn<WaitlistStore>(async () => {})
    const server = signIn(oauth, { allowedUserIds: [PERSON], waitlistStore: store })
    await login(server)
    expect(store.mock.calls).toEqual([[PERSON, null]])
  })

  it('signs in when the waitlist store fails, and logs why without the email', async () => {
    const oauth = discordOAuth()
    oauth.state.scope = 'identify email'
    const log = vi.fn<(message: string) => void>()
    const server = signIn(oauth, {
      allowedUserIds: [PERSON],
      log,
      waitlistStore: async () => {
        throw new Error('D1_ERROR: no such table: waitlist')
      },
    })
    const { tokens } = await login(server)
    expect(await server.status(tokens.access_token)).toBe('authorized')
    const logged = log.mock.calls.join('\n')
    expect(logged).toContain(PERSON)
    expect(logged).toContain('no such table')
    expect(logged).not.toContain('private-')
  })

  it('saves the person without an email when Discord’s profile lookup fails, and logs no profile data', async () => {
    const oauth = discordOAuth()
    oauth.state.scope = 'identify email'
    oauth.state.profileStatus = 503
    const log = vi.fn<(message: string) => void>()
    const store = vi.fn<WaitlistStore>(async () => {})
    const server = signIn(oauth, { allowedUserIds: [PERSON], log, waitlistStore: store })
    const { tokens } = await login(server)
    expect(await server.status(tokens.access_token)).toBe('authorized')
    expect(store.mock.calls).toEqual([[PERSON, null]])
    const logged = log.mock.calls.join('\n')
    expect(logged).toContain(PERSON)
    expect(logged).not.toContain('private-')
  })

  it('starts with all of the community settings or none, and refuses anything in between', async () => {
    const load = (env: Record<string, string>) =>
      Effect.runPromise(
        communityConfig.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          Effect.result,
        ),
      )
    const all = {
      DISCORD_COMMUNITY_GUILD_ID: community.guildId,
      DISCORD_COMMUNITY_BOT_TOKEN: 'bot-token',
      DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
    }
    expect(await load({})).toMatchObject({ _tag: 'Success', success: undefined })
    expect(await load(all)).toMatchObject({
      _tag: 'Success',
      success: {
        guildId: community.guildId,
        waitlistRoleId: community.waitlistRoleId,
        defaultRoleIds: [],
      },
    })
    expect(
      await load({
        ...all,
        DISCORD_COMMUNITY_DEFAULT_ROLE_IDS: ' 678901234567890123, 789012345678901234',
      }),
    ).toMatchObject({
      _tag: 'Success',
      success: { defaultRoleIds: ['678901234567890123', '789012345678901234'] },
    })
    for (const [env, variable] of [
      [{ DISCORD_COMMUNITY_GUILD_ID: community.guildId }, 'DISCORD_COMMUNITY_BOT_TOKEN'],
      [{ ...all, DISCORD_COMMUNITY_WAITLIST_ROLE_ID: '' }, 'DISCORD_COMMUNITY_WAITLIST_ROLE_ID'],
      [{ ...all, DISCORD_COMMUNITY_GUILD_ID: 'textile' }, 'DISCORD_COMMUNITY_GUILD_ID'],
      [
        { ...all, DISCORD_COMMUNITY_DEFAULT_ROLE_IDS: '678901234567890123,levels' },
        'DISCORD_COMMUNITY_DEFAULT_ROLE_IDS',
      ],
      [
        { DISCORD_COMMUNITY_DEFAULT_ROLE_IDS: '678901234567890123' },
        'DISCORD_COMMUNITY_WAITLIST_ROLE_ID',
      ],
    ] as const) {
      const result = await load(env)
      expect(result).toMatchObject({ _tag: 'Failure' })
      expect(result._tag === 'Failure' && result.failure).toBeInstanceOf(ConfigurationError)
      expect(result._tag === 'Failure' && result.failure.variable).toContain(variable)
    }
  })
})
