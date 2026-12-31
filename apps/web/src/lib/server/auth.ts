import { error } from '@sveltejs/kit'

// Sign-in goes through the auth server, Textile's OAuth server, exactly as `scripts/login.mjs` does: dynamic client
// registration, the authorization code flow with S256 PKCE, and the `mcp` scope and resource. The auth server signs
// the person in with Discord and checks that they have access, so the site needs neither a Discord application nor an
// access list. On textile.cx and on staging the auth server is apps/auth, which on staging is central too.

/** Holds the sign-in's state, PKCE verifier, and client registration between leaving for the auth server and coming back. */
export const FLOW_COOKIE = '__Host-textile_oauth'
export const FLOW_SECONDS = 600

/** What the flow cookie holds, sealed under `SESSION_KEY`. */
export interface Flow {
  readonly state: string
  readonly verifier: string
  readonly clientId: string
  /** Started from the servers' page, to list a person's servers, so it goes back there. */
  readonly servers?: boolean
  /**
   * The invite the person came by. It waits here, not at the auth server, so only the browser that opened the link can
   * spend it, once it's back from signing in.
   */
  readonly invite?: string
}

/**
 * Where a sign-in that didn't finish lands: nobody turned the person away, so `/access`, or the invite they came by,
 * asks them to try again.
 */
export const failed = (invite: string | undefined) =>
  invite === undefined ? '/access?failed' : `${invitePath(invite)}?failed`

export const invitePath = (code: string) => `/invite/${encodeURIComponent(code)}`

/** Where someone signed in belongs: the dashboard where this site has one, else the page that says they have access. */
export const home = (env: Env) => (env.DASHBOARD === 'on' ? '/dashboard' : '/access')

/** The auth server sends the person back here: `https://textile.cx/auth/callback`, or the same path on another origin. */
export const callbackUrl = (origin: string) => `${origin}/auth/callback`

/** The auth server's origin and the key that seals the sign-in cookies. Sign-in is off until both are set. */
export function signInConfig(env: Env) {
  if (!env.AUTH_URL || !env.SESSION_KEY) error(503, 'Sign-in is not available on this site yet.')
  return { issuer: new URL(env.AUTH_URL).origin, sessionKey: env.SESSION_KEY }
}

/**
 * A request to the auth server, through the `AUTH` binding when there is one: a service binding to the auth Worker on
 * Cloudflare, or central inside the cluster when self-hosted. Without it, as in a local preview, the request goes out
 * to `AUTH_URL`. Either way it carries the Access service token when one is set. Rejects when it can't be reached.
 */
export const authFetch = (env: Env, url: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers)
  if (env.ACCESS_CLIENT_ID && env.ACCESS_CLIENT_SECRET) {
    headers.set('CF-Access-Client-Id', env.ACCESS_CLIENT_ID)
    headers.set('CF-Access-Client-Secret', env.ACCESS_CLIENT_SECRET)
  }
  // A redirect would carry the service token elsewhere; as a non-2xx answer, it fails the request instead.
  const request: RequestInit = { ...init, headers, redirect: 'manual' }
  return env.AUTH ? env.AUTH.fetch(url, request) : fetch(url, request)
}

/**
 * A sign-in's request to the auth server, which fails the sign-in when it can't be reached. Through the binding, it
 * names the address `visit` came from, whose sign-ins the auth Worker limits. Over the internet, Cloudflare names the
 * caller itself and refuses a request that already does.
 */
const toAuth = (env: Env, visit: Request, url: string, init: RequestInit) => {
  const headers = new Headers(init.headers)
  const address = visit.headers.get('cf-connecting-ip')
  if (env.AUTH && address !== null) headers.set('cf-connecting-ip', address)
  return authFetch(env, url, { ...init, headers }).catch(() => error(502, UNAVAILABLE))
}

const UNAVAILABLE = 'Sign-in is unavailable right now. Try again in a minute.'

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

/** A new sign-in: a client registration for this origin's callback, a state, and a PKCE verifier. */
export async function startFlow(
  env: Env,
  visit: Request,
  issuer: string,
  origin: string,
): Promise<Flow> {
  const registration = await toAuth(env, visit, `${issuer}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Textile',
      redirect_uris: [callbackUrl(origin)],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    }),
  })
  if (!registration.ok) error(502, UNAVAILABLE)
  const { client_id } = (await registration.json()) as { client_id: string }
  return {
    state: crypto.randomUUID(),
    verifier: base64url(crypto.getRandomValues(new Uint8Array(32))),
    clientId: client_id,
  }
}

/** The auth server's authorization page for `flow`. */
export async function authorizeUrl(issuer: string, origin: string, flow: Flow) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(flow.verifier))
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: flow.clientId,
    redirect_uri: callbackUrl(origin),
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
    scope: 'mcp',
    resource: `${issuer}/mcp`,
    state: flow.state,
    // That there is an invite, never which: the auth server then lets the person come back with it.
    ...(flow.invite === undefined ? {} : { invited: '' }),
  })
  return `${issuer}/authorize?${query}`
}

/** Whether an invite link lets someone new in, and why not. */
export type InviteState = 'open' | 'used-up' | 'ended' | 'stopped' | 'unknown'

/** What the auth server says of the invite `code`, whose tries it limits per visitor as it does sign-ins. */
export async function inviteState(
  env: Env,
  visit: Request,
  issuer: string,
  code: string,
): Promise<InviteState> {
  // In the body, since a URL is logged.
  const response = await toAuth(env, visit, `${issuer}/invite`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code }),
  })
  if (response.status === 429) error(429, 'Too many tries. Try again in a minute.')
  if (!response.ok) error(503, "This invite couldn't be checked. Try again in a minute.")
  return ((await response.json()) as { state: InviteState }).state
}

/**
 * Trades the callback's code, and the invite the person came by, for the auth server's access token and how many seconds
 * it lasts. `refused` when the invite doesn't let them in.
 */
export async function redeem(
  env: Env,
  visit: Request,
  issuer: string,
  origin: string,
  flow: Flow,
  code: string,
) {
  const response = await toAuth(env, visit, `${issuer}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackUrl(origin),
      client_id: flow.clientId,
      code_verifier: flow.verifier,
      resource: `${issuer}/mcp`,
      ...(flow.invite === undefined ? {} : { invite: flow.invite }),
    }),
  })
  if (response.status === 403) return 'refused'
  if (!response.ok) error(400, 'Sign-in failed. Try signing in again.')
  const { access_token, expires_in } = (await response.json()) as {
    access_token: string
    expires_in: number
  }
  return { token: access_token, seconds: expires_in }
}
