// The browser sign-in behind `textile login` and scripts/login.mjs: an OAuth client that imports
// only Node's own modules, as relay.ts explains. Bot tokens never enter it or the file it writes.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname } from 'node:path'
import { accessTokenHeaders, type IssuedTokens, type Login, locked, RelayError } from './relay.ts'

/** Long enough to make a bot in the Developer Portal while the page waits for its token. */
const SIGN_IN_TIMEOUT_MS = 15 * 60_000

export interface SignInOptions {
  /** The relay's MCP URL. */
  readonly endpoint: string
  /** Where to save the login. */
  readonly output: string
  /** Replace a login already saved there. */
  readonly replace: boolean
  /** Open the browser, rather than only print the URL. */
  readonly open: boolean
  /** What the consent page and the dashboard call this client. */
  readonly clientName: string
}

const random = () => randomBytes(32).toString('base64url')

const store = async (output: string, credentials: Login, replace: boolean) => {
  await mkdir(dirname(output), { recursive: true, mode: 0o700 })
  const target = replace ? `${output}.${random()}.tmp` : output
  await writeFile(target, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  // After any refresh of the old login that's under way, which would otherwise save over this one.
  if (replace) await locked(output, () => rename(target, output))
  process.stderr.write(`Login saved to ${output} (owner-only permissions).\n`)
}

/** Fails when `output` exists, so a login isn't used up only to find that at the end. */
const checkUnused = async (output: string) => {
  try {
    await readFile(output)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw new RelayError(
    `Login file exists. Use --replace, or choose another --output path: ${output}`,
  )
}

/** Sign in to the relay at `endpoint` through the browser, and save the login to `output`. */
export const signIn = async ({ endpoint, output, replace, open, clientName }: SignInOptions) => {
  const url = new URL(endpoint)
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  ) {
    throw new RelayError('Use HTTPS for a remote relay.')
  }
  const issuer = url.origin
  const resource = `${issuer}/mcp`
  // For a relay behind Cloudflare Access, such as staging.
  const access = accessTokenHeaders(
    process.env.TEXTILE_ACCESS_CLIENT_ID,
    process.env.TEXTILE_ACCESS_CLIENT_SECRET,
  )
  const post = async <A>(
    path: string,
    body: string | URLSearchParams,
    type = 'application/x-www-form-urlencoded',
  ) => {
    const response = await fetch(`${issuer}${path}`, {
      method: 'POST',
      headers: { 'content-type': type, ...access },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok)
      throw new RelayError(`OAuth request ${path} failed (${response.status}). Start login again.`)
    return (await response.json()) as A
  }

  if (!replace) await checkUnused(output)
  const verifier = random()
  const state = random()
  const code = Promise.withResolvers<string>()
  code.promise.catch(() => {}) // Awaited below; an early callback must not become an unhandled rejection.
  const server = createServer((request, response) => {
    const callback = new URL(request.url ?? '/', 'http://127.0.0.1')
    response.setHeader('cache-control', 'no-store')
    response.setHeader('content-type', 'text/plain; charset=utf-8')
    response.setHeader('referrer-policy', 'no-referrer')
    if (
      request.method !== 'GET' ||
      callback.pathname !== '/callback' ||
      callback.searchParams.get('state') !== state ||
      callback.searchParams.get('iss') !== issuer
    ) {
      response.writeHead(400).end('Invalid login callback. Return to the original login tab.')
      return
    }
    if (callback.searchParams.has('error')) {
      response.writeHead(400).end('Login cancelled. Run the login command to try again.')
      code.reject(new RelayError('Discord login cancelled.'))
      return
    }
    const received = callback.searchParams.get('code')
    if (!received) {
      response.writeHead(400).end('Missing authorization code.')
      return
    }
    response.end('Discord login received. Return to your terminal.')
    code.resolve(received)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const timeout = setTimeout(
    () => code.reject(new RelayError('Login timed out. Run the command again.')),
    SIGN_IN_TIMEOUT_MS,
  )
  try {
    // Listening on a port, so its address is never a pipe's path.
    const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`
    const client = await post<Pick<Login, 'client_id'>>(
      '/register',
      JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
      'application/json',
    )
    const authorization = new URL('/authorize', issuer)
    authorization.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      scope: 'mcp',
      resource,
      state,
    }).toString()
    process.stderr.write(`Open this URL and continue with Discord:\n${authorization}\n`)
    if (open) {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
      const child = spawn(opener, [authorization.href], { stdio: 'ignore' })
      child.on('error', () => process.stderr.write('Open the printed URL in your browser.\n'))
    }
    const tokens = await post<IssuedTokens>(
      '/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: await code.promise,
        code_verifier: verifier,
        client_id: client.client_id,
        redirect_uri: redirect,
        resource,
      }),
    )
    // The bridge refreshes from `expires_at` and rewrites this file in the same shape.
    await store(
      output,
      {
        resource,
        client_id: client.client_id,
        ...tokens,
        expires_at: Math.floor(Date.now() / 1000) + tokens.expires_in,
      },
      replace,
    )
  } finally {
    clearTimeout(timeout)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}
