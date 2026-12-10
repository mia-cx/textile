import type { Cookies } from '@sveltejs/kit'

/**
 * The signed-in person, kept in an AES-256-GCM encrypted, HttpOnly cookie under `SESSION_KEY`. There is no database:
 * the cookie is the whole session. The auth server checked its allowlist when it let the person in, and `token` is the
 * access token it issued them.
 */
export interface Session {
  readonly token: string
}

export const SESSION_COOKIE = '__Host-textile_session'
const MAX_AGE_SECONDS = 7 * 86_400
const IV_BYTES = 12

const encode = (data: Uint8Array) =>
  btoa(String.fromCharCode(...data))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
const decode = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

const importKey = (secret: string) =>
  crypto.subtle.importKey(
    'raw',
    Uint8Array.from(atob(secret), (c) => c.charCodeAt(0)),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  )

/**
 * `value` sealed under `key` for `purpose`, until `seconds` from now. The purpose is authenticated, so a value sealed
 * for one cookie never opens as another.
 */
export async function seal(key: string, purpose: string, value: object, seconds: number) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const payload = new TextEncoder().encode(
    JSON.stringify({ ...value, exp: Date.now() + seconds * 1000 }),
  )
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(purpose) },
    await importKey(key),
    payload,
  )
  return `${encode(iv)}.${encode(new Uint8Array(sealed))}`
}

/** What `seal` sealed under `key` for `purpose`, if it did and it hasn't expired. */
export async function unseal<T>(
  key: string | undefined,
  purpose: string,
  text: string | undefined,
) {
  const [iv, sealed] = text?.split('.') ?? []
  if (!key || !iv || !sealed) return undefined
  try {
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode(iv), additionalData: new TextEncoder().encode(purpose) },
      await importKey(key),
      decode(sealed),
    )
    const { exp, ...value } = JSON.parse(new TextDecoder().decode(opened)) as T & { exp: number }
    return exp > Date.now() ? (value as T) : undefined
  } catch {
    // Not base64url, or sealed under another key or purpose: not a value this site wrote.
    return undefined
  }
}

/**
 * How the sign-in cookies are set. Their `__Host-` names make browsers refuse them unless they are Secure, on `/`, and
 * host-only, so no other host under the site's domain, such as the Activity host that serves agent-written pages, can
 * set or shadow them. Browsers treat `localhost` as secure, so a local preview still signs in over plain http.
 */
export const cookieOptions = { path: '/', httpOnly: true, sameSite: 'lax', secure: true } as const

/** Keeps `session` for seven days, or until the auth server's token expires, if sooner. */
export async function writeSession(
  cookies: Cookies,
  key: string,
  session: Session,
  seconds: number,
) {
  const maxAge = Math.min(seconds, MAX_AGE_SECONDS)
  cookies.set(SESSION_COOKIE, await seal(key, SESSION_COOKIE, session, maxAge), {
    ...cookieOptions,
    maxAge,
  })
}

export const readSession = (cookies: Cookies, key: string | undefined) =>
  unseal<Session>(key, SESSION_COOKIE, cookies.get(SESSION_COOKIE))

export const endSession = (cookies: Cookies) => cookies.delete(SESSION_COOKIE, cookieOptions)
