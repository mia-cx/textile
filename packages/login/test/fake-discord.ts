import { createHash } from 'node:crypto'
import { Redacted } from 'effect'
import { expect } from 'vitest'
import type { LoginConfig, PersonGuild } from '../src/index.ts'

/**
 * Discord and an OAuth client, faked for every test of the sign-in: this package's, central's in
 * apps/server, and the auth server Worker's in apps/auth.
 */

export const loginConfig: LoginConfig = {
  publicBaseUrl: 'https://relay.test',
  clientId: '123456789012345678',
  clientSecret: Redacted.make('test-client-secret'),
  encryptionKey: Redacted.make(Buffer.alloc(32, 7).toString('base64')),
}

/** The community server sign-in adds people to, with its bot and Waitlist role. */
export const community = {
  guildId: '456789012345678901',
  botToken: Redacted.make('private-community-bot-token'),
  waitlistRoleId: '567890123456789012',
}

/**
 * Fake only Discord's external OAuth endpoints and the community server's member endpoints; the
 * issuer, crypto, and browser checks are real. Refreshes rotate like Discord's: a refresh token
 * works once and revokes its access token.
 */
export const discordOAuth = () => {
  const state = {
    revoked: false,
    applicationId: loginConfig.clientId,
    userId: '234567890123456789',
    status: 200,
    /** The scopes Discord grants, as its token response lists them. */
    scope: 'identify',
    /** The account's email, which `/users/@me` shows only to a grant with the `email` scope. */
    email: 'private-person@example.test' as string | null,
    /** The account's servers, which `/users/@me/guilds` shows only to a grant with `guilds`. */
    guilds: [] as ReadonlyArray<PersonGuild>,
    /** Whether the account proved it owns `email`. */
    verified: true,
    /** What `/users/@me` answers with when not 200. */
    profileStatus: 200,
    /** What the community server's member endpoints answer with when not 200. */
    guildStatus: 200,
    /** Answers the member endpoints give, in order, before answering as above. */
    guildReplies: [] as Array<Response>,
  }
  /** The community server's members, by user ID, with their roles. */
  const members = new Map<string, Set<string>>()
  const calls: Array<{ path: string; init: RequestInit | undefined }> = []
  /** Live refresh token → the access token it revokes when spent. */
  const grants = new Map<string, string>()
  const live = new Set<string>()
  let issued = 0
  const memberPath = new RegExp(`/guilds/${community.guildId}/members/(\\d+)(?:/roles/(\\d+))?$`)
  /** `/users/@me`, which shows the email only to a grant with the `email` scope. */
  const profile = () => {
    if (state.profileStatus !== 200)
      return Response.json(
        { message: `${state.email} is not available right now` },
        { status: state.profileStatus },
      )
    return Response.json({
      id: state.userId,
      username: 'person',
      ...(state.scope.split(' ').includes('email')
        ? { email: state.email, verified: state.email !== null && state.verified }
        : {}),
    })
  }
  /** `/users/@me/guilds`, which only a live grant with the `guilds` scope reads. */
  const guilds = (bearer: string | undefined) =>
    live.has(bearer ?? '') && state.scope.split(' ').includes('guilds')
      ? Response.json(state.guilds)
      : Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
  /** Discord's add-member and add-role endpoints, as the community bot meets them. */
  const addMember = (userId: string, role: string | undefined, init: RequestInit) => {
    const bot = `Bot ${Redacted.value(community.botToken)}`
    if (new Headers(init.headers).get('authorization') !== bot)
      return Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
    const scripted = state.guildReplies.shift()
    if (scripted !== undefined) {
      // A scripted success does what Discord's would: the role is the member's.
      if (scripted.ok && role !== undefined) members.get(userId)?.add(role)
      return scripted
    }
    if (state.guildStatus !== 200)
      return Response.json(
        { message: 'Missing Permissions', code: 50013 },
        { status: state.guildStatus },
      )
    const roles = members.get(userId)
    if (role !== undefined) {
      if (roles === undefined) return Response.json({ message: 'Unknown Member' }, { status: 404 })
      roles.add(role)
      return new Response(null, { status: 204 })
    }
    // Discord ignores `roles` for someone already in the server.
    if (roles !== undefined) return new Response(null, { status: 204 })
    const body: { access_token: string; roles: Array<string> } = JSON.parse(String(init.body))
    if (!live.has(body.access_token))
      return Response.json({ message: 'Invalid OAuth2 access token' }, { status: 403 })
    members.set(userId, new Set(body.roles))
    return Response.json({ user: { id: userId }, roles: body.roles }, { status: 201 })
  }
  const network: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    // Like fetch, an aborted request never reaches Discord.
    init?.signal?.throwIfAborted()
    calls.push({ path, init })
    if (state.revoked) return Response.json({ error: 'invalid_token' }, { status: 401 })
    if (state.status !== 200) return Response.json({}, { status: state.status })
    if (path.endsWith('/oauth2/token')) {
      const body = new URLSearchParams(String(init?.body))
      if (body.get('grant_type') === 'refresh_token') {
        const spent = grants.get(body.get('refresh_token') ?? '')
        if (spent === undefined) return Response.json({ error: 'invalid_grant' }, { status: 400 })
        grants.delete(body.get('refresh_token') ?? '')
        live.delete(spent)
      }
      issued += 1
      const access = `private-discord-user-access-${issued}`
      const refresh = `private-discord-user-refresh-${issued}`
      grants.set(refresh, access)
      live.add(access)
      return Response.json({
        access_token: access,
        refresh_token: refresh,
        token_type: 'Bearer',
        scope: state.scope,
        expires_in: 604800,
      })
    }
    const [, member, role] = memberPath.exec(path) ?? []
    if (member !== undefined && init?.method === 'PUT') return addMember(member, role, init)
    const bearer = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '')
    if (path.endsWith('/@me') && !live.has(bearer ?? ''))
      return Response.json({ message: '401' }, { status: 401 })
    if (path.endsWith('/users/@me')) return profile()
    if (path.endsWith('/users/@me/guilds')) return guilds(bearer)
    if (path.endsWith('/oauth2/@me')) {
      return Response.json({
        application: { id: state.applicationId },
        user: { id: state.userId, username: 'test-person', global_name: 'Test Person' },
        scopes: ['identify'],
        expires: new Date(Date.now() + 604800_000).toISOString(),
      })
    }
    throw new Error(`Unexpected Discord request: ${path}`)
  }
  return { state, calls, members, fetch: network }
}

/** Whatever answers the OAuth routes: a login's `fetch`, central's relay, or the auth server Worker. */
type Relay = { fetch: (request: Request) => Promise<Response> }
/** A third-party MCP client's loopback callback. */
export const CLIENT_REDIRECT = 'http://127.0.0.1:45678/callback'

/**
 * Registers a client and opens `/authorize`, which sends every client straight to Discord. `origin`
 * is the OAuth server's configured public origin; `redirect` is the client's callback, and `name`
 * what it calls itself. `invited` as the site says its person came by an invite.
 */
export const beginLogin = async (
  relay: Relay,
  origin = loginConfig.publicBaseUrl,
  redirect = CLIENT_REDIRECT,
  name = 'Test MCP client',
  invited = false,
) => {
  const registered = await relay.fetch(
    new Request(`${origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [redirect],
        grant_types: ['authorization_code', 'refresh_token'],
      }),
    }),
  )
  expect(registered.status).toBe(201)
  const clientId: string = (await registered.json()).client_id
  const verifier = 'v'.repeat(43)
  const authorize = new URL(`${origin}/authorize`)
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    code_challenge_method: 'S256',
    scope: 'mcp',
    resource: `${origin}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    state: 'client-state',
    ...(invited ? { invited: '' } : {}),
  }).toString()
  const started = await relay.fetch(new Request(authorize))
  expect(started.status).toBe(302)
  const discordUrl = new URL(started.headers.get('location') ?? '')
  expect(`${discordUrl.origin}${discordUrl.pathname}`).toBe('https://discord.com/oauth2/authorize')
  const cookie = started.headers.get('set-cookie')?.split(';')[0] ?? ''
  return { origin, clientId, verifier, redirect, cookie, discordUrl, authorize }
}

/** Discord sending the browser back after the person approves Textile's Discord application. */
export const returnFromDiscord = async (
  relay: Relay,
  started: Awaited<ReturnType<typeof beginLogin>>,
) => {
  const callback = new URL(`${started.origin}/auth/discord/callback`)
  callback.search = new URLSearchParams({
    state: started.discordUrl.searchParams.get('state') ?? '',
    code: 'discord-single-use-code',
    iss: 'https://discord.com',
  }).toString()
  const response = await relay.fetch(new Request(callback, { headers: { cookie: started.cookie } }))
  return { callback, response }
}

/**
 * The answer a browser posts from the consent page, `grant` being the page's sealed grant, and
 * `fields` the bots ticked and the token typed there.
 */
export const answerConsent = (
  relay: Relay,
  started: Awaited<ReturnType<typeof beginLogin>>,
  grant: string,
  decision: 'allow' | 'deny' | 'add',
  headers: Record<string, string> = { cookie: started.cookie, origin: started.origin },
  { bots = [], token = '' }: { bots?: ReadonlyArray<string>; token?: string } = {},
) =>
  relay.fetch(
    new Request(`${started.origin}/authorize`, {
      method: 'POST',
      headers,
      body: new URLSearchParams([
        ['grant', grant],
        ...bots.map((bot) => ['bot', bot]),
        ['token', token],
        ['decision', decision],
      ]),
    }),
  )

/** The sealed grant in a consent page. */
export const grantOf = (html: string) => /name="grant" value="([^"]+)"/.exec(html)?.[1] ?? ''

/** Where a page's "Back to <client>" link goes. */
export const backOf = (html: string) =>
  (/href="([^"]+)">Back to /.exec(html)?.[1] ?? '').replace(/&#(\d+);/g, (_, c) =>
    String.fromCharCode(Number(c)),
  )

/**
 * Returns from Discord and finishes as a person would: connects the client when Textile asks, letting
 * it act as `bots`, or, turned away, follows the page back to the client.
 */
export const finishLogin = async (
  relay: Relay,
  started: Awaited<ReturnType<typeof beginLogin>>,
  bots: ReadonlyArray<string> = [],
) => {
  const { origin, discordUrl } = started
  const { callback, response } = await returnFromDiscord(relay, started)
  let destination: URL
  if (response.status === 302) destination = new URL(response.headers.get('location') ?? '')
  else {
    expect(response.status).toBe(200)
    const html = await response.text()
    const grant = grantOf(html)
    if (grant === '') destination = new URL(backOf(html))
    else {
      const connected = await answerConsent(relay, started, grant, 'allow', undefined, { bots })
      expect(connected.status).toBe(302)
      destination = new URL(connected.headers.get('location') ?? '')
    }
  }
  // The code goes to the redirect the client registered, or the client never receives it.
  expect(destination.origin + destination.pathname).toBe(started.redirect)
  expect(destination.searchParams.get('state')).toBe('client-state')
  expect(destination.searchParams.get('iss')).toBe(origin)
  const params = {
    grant_type: 'authorization_code',
    code: destination.searchParams.get('code') ?? '',
    code_verifier: started.verifier,
    client_id: started.clientId,
    redirect_uri: started.redirect,
    resource: `${origin}/mcp`,
  }
  return { params, discordUrl, callback, destination }
}

export const redeem = (
  relay: Relay,
  params: Record<string, string>,
  origin = loginConfig.publicBaseUrl,
) =>
  relay.fetch(
    new Request(`${origin}/token`, {
      method: 'POST',
      body: new URLSearchParams(params),
    }),
  )

/** The access token of the site itself, signed in by its own callback, as the dashboard calls. */
export const siteLogin = async (relay: Relay, origin = loginConfig.publicBaseUrl) => {
  const { params } = await finishLogin(
    relay,
    await beginLogin(relay, origin, `${origin}/auth/callback`),
  )
  const response = await redeem(relay, params, origin)
  expect(response.status).toBe(200)
  return ((await response.json()) as { access_token: string }).access_token
}

export const login = async (
  relay: Relay,
  origin = loginConfig.publicBaseUrl,
  bots: ReadonlyArray<string> = [],
) => {
  const started = await beginLogin(relay, origin)
  const finished = await finishLogin(relay, started, bots)
  const response = await redeem(relay, finished.params, origin)
  expect(response.status).toBe(200)
  const tokens: { access_token: string; refresh_token: string } = await response.json()
  return { ...started, ...finished, tokens }
}
