// How the CLI and the scripts in scripts/ reach the hosted relay: the login saved on this machine,
// kept fresh, and the errors worth telling a person. The login names the bots it may act as, so a bot
// token is sent only where one is saved or given. No credentials in agent configs.
// The scripts run this file as it is, from a checkout with nothing installed or built, so it and
// login.ts import only Node's own modules.
import { randomBytes } from 'node:crypto'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** Where this machine's login is saved, and a bot token where one is. */
export const configDirectory = () =>
  process.env.DISCORD_MCP_CONFIG_DIR ?? join(homedir(), '.config', 'discord-mcp')
/** The login saved on this machine, which every script and the CLI share. */
export const loginPath = () => join(configDirectory(), 'login.json')

const REFRESH_EARLY_SECONDS = 24 * 3600
// A refresh request times out after 15 seconds, so an older lock belongs to a crashed bridge.
const LOCK_STALE_MS = 30_000
const REQUEST_TIMEOUT_MS = 120_000

/** An error whose message is for the person running the script. */
export class RelayError extends Error {}
/** The saved login is missing or no longer works, so only signing in again helps. */
export class SignInError extends RelayError {}

/** A saved login, as login.ts writes it. */
export interface Login {
  readonly resource: string
  readonly client_id: string
  readonly access_token: string
  readonly refresh_token?: string
  /** In epoch seconds. */
  readonly expires_at: number
}

/** What the relay's `/token` answers, for a sign-in and a refresh alike. */
export interface IssuedTokens {
  readonly access_token: string
  readonly refresh_token: string
  /** In seconds from now. */
  readonly expires_in: number
}

/** What a refusal's JSON body says: the `error` it names, and what to do about it. */
const refusalOf = async (response: Response) =>
  ((await response.json().catch(() => undefined)) ?? {}) as {
    readonly error?: string
    readonly error_description?: string
  }

/** A JSON-RPC message the relay answers with. */
export interface McpMessage {
  readonly id?: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/** A Cloudflare Access service token's headers, or none for a relay that isn't behind Access. */
export const accessTokenHeaders = (
  id: string | undefined,
  secret: string | undefined,
): Record<string, string> => {
  if (!id !== !secret)
    throw new RelayError('Set TEXTILE_ACCESS_CLIENT_ID and TEXTILE_ACCESS_CLIENT_SECRET together.')
  return id && secret ? { 'cf-access-client-id': id, 'cf-access-client-secret': secret } : {}
}

/**
 * The Access service token for a relay behind Access such as staging: from the environment, or
 * else from access.env beside login.json, so agent configs hold no credentials. Read per request,
 * as bot.env is, so a rotated token reaches running bridges.
 */
const accessHeaders = async () => {
  const file = await readFile(join(configDirectory(), 'access.env'), 'utf8').catch(() => '')
  const fromFile = (name: string) => new RegExp(`^${name}=(\\S+)$`, 'm').exec(file)?.[1]
  return accessTokenHeaders(
    process.env.TEXTILE_ACCESS_CLIENT_ID ?? fromFile('TEXTILE_ACCESS_CLIENT_ID'),
    process.env.TEXTILE_ACCESS_CLIENT_SECRET ?? fromFile('TEXTILE_ACCESS_CLIENT_SECRET'),
  )
}

const now = () => Math.floor(Date.now() / 1000)
const readLogin = async (): Promise<Login> => JSON.parse(await readFile(loginPath(), 'utf8'))
const needsSetup = () =>
  new SignInError('Discord MCP needs setup. Follow the agent setup instructions in README.md.')

/** The login saved on this machine. Throws when there is none that could work. */
export const savedLogin = async () => {
  try {
    const login = await readLogin()
    const resource = new URL(login.resource)
    if (
      typeof login.access_token !== 'string' ||
      resource.username ||
      resource.password ||
      (resource.protocol !== 'https:' &&
        !(resource.protocol === 'http:' && resource.hostname === '127.0.0.1'))
    ) {
      throw new Error('Invalid login')
    }
    return login
  } catch {
    throw needsSetup()
  }
}

/** The bot token in bot.env, or undefined when none is saved. */
export const savedBotToken = async () =>
  /^DISCORD_BOT_TOKEN=(\S+)$/m.exec(
    await readFile(join(configDirectory(), 'bot.env'), 'utf8').catch(() => ''),
  )?.[1]

/**
 * Run `task` while holding the lock file of the login saved at `file`, which every bridge that
 * refreshes it and every sign-in that replaces it take in turn.
 */
export const locked = async <A>(file: string, task: () => Promise<A>): Promise<A> => {
  const lock = `${file}.lock`
  for (;;) {
    try {
      await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const age = await stat(lock).then(
        (lockStat) => Date.now() - lockStat.mtimeMs,
        () => 0,
      )
      if (age > LOCK_STALE_MS) await rm(lock, { force: true })
      else await delay(50)
    }
  }
  try {
    return await task()
  } finally {
    await rm(lock, { force: true })
  }
}

/**
 * Replace `stale` with a rotated login. A refresh revokes the previous tokens, so bridges
 * take turns: whoever finds login.json already rotated uses that result instead.
 */
const refresh = (stale: Login) =>
  locked(loginPath(), async () => {
    const current = await readLogin()
    if (current.refresh_token !== stale.refresh_token) return current
    const response = await fetch(new URL('/token', current.resource), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(await accessHeaders()),
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: current.refresh_token ?? '',
        client_id: current.client_id,
        resource: current.resource,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      if ((await refusalOf(response)).error !== 'invalid_grant')
        throw new RelayError(`Discord login refresh failed (HTTP ${response.status}).`)
      // Someone may have moved a login made on another machine here meanwhile, without the lock.
      const latest = await readLogin()
      if (latest.refresh_token !== current.refresh_token) return latest
      throw new SignInError('Discord login expired. Run the login helper again.')
    }
    const tokens = (await response.json()) as IssuedTokens
    if (
      typeof tokens.access_token !== 'string' ||
      typeof tokens.refresh_token !== 'string' ||
      !Number.isInteger(tokens.expires_in)
    )
      throw new RelayError('Discord login refresh failed (invalid response).')
    // Copy only token fields, so a response cannot redirect `resource` or swap `client_id`.
    const next: Login = {
      ...current,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: now() + tokens.expires_in,
    }
    const temporary = `${loginPath()}.${randomBytes(16).toString('hex')}.tmp`
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, loginPath())
    return next
  })

/**
 * Which bot to act as: the one of `botToken`, or the one `botId` names among the bots chosen at
 * sign-in, whose token stays with Textile. With neither, the saved token's bot, or without a saved
 * token, whichever the login may act as.
 */
export interface ActingAs {
  readonly botToken?: string | undefined
  readonly botId?: string | undefined
  /** Set in a GitHub Actions deploy, which has no login: its repository proves itself instead. */
  readonly github?: GithubDeploy | undefined
}

/** Where a deploy from GitHub Actions goes, and the bot it's for. */
export interface GithubDeploy {
  /** The relay's MCP URL. */
  readonly resource: string
  readonly botId: string
}

/** How long GitHub may take to give a token. */
const GITHUB_TIMEOUT_MS = 15_000

/** A token GitHub signs that says which repository and commit this job runs for, for `audience` only. */
const githubToken = async (audience: string) => {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = process.env
  if (!url || !bearer) {
    throw new RelayError(
      "This job can't ask GitHub for a token. Give it `id-token: write` under `permissions`.",
    )
  }
  const response = await fetch(`${url}&audience=${encodeURIComponent(audience)}`, {
    headers: { authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  }).catch(() => undefined)
  const answer = (await response?.json().catch(() => undefined)) as { value?: string } | undefined
  if (response?.ok && typeof answer?.value === 'string') return answer.value
  throw new RelayError(
    `GitHub gave this job no token (${response ? `HTTP ${response.status}` : 'no answer'}). Run it again.`,
  )
}

/** The response `send` gets as this job's repository. Each token works once, so each request takes one. */
const asRepository = async (
  send: (resource: string, headers: Record<string, string>) => Promise<Response>,
  { resource, botId }: GithubDeploy,
) => {
  const token = await githubToken(`${new URL(resource).origin}/bots/${botId}`)
  const response = await send(resource, {
    authorization: `Bearer ${token}`,
    ...(await accessHeaders()),
  })
  if (![401, 403, 429, 503].includes(response.status)) return response
  const { error_description: description } = await refusalOf(response)
  throw new RelayError(description ?? `Textile refused this deploy (HTTP ${response.status}).`)
}

/** Why the relay refused with 403, from the code its body names, for the person running the script. */
const refused = (
  { error, error_description: description }: Awaited<ReturnType<typeof refusalOf>>,
  sentToken: boolean,
) => {
  if (error === 'access_denied')
    return 'This Discord account has no access. Open an invite link and sign in there, or ask the operator.'
  if (error === 'invalid_bot_token' && !sentToken)
    return "This relay needs your bot's token. Save it in bot.env, as the setup instructions describe."
  // The relay writes a description for the person when their login may not act as the bot.
  return error === 'invalid_bot_token' || description === undefined
    ? 'Discord rejected the bot token or its permissions.'
    : description
}

/**
 * The response `send(resource, headers)` gets as the signed-in person and their bot, with the login
 * refreshed when it ends soon, or once the relay rejects it. Throws when either is refused. Saved
 * credentials are read each time, so replacing them also updates a running script. A bot named by
 * `botId` is left for `send` to name, since where it goes depends on the path.
 */
export const signedIn = async (
  send: (resource: string, headers: Record<string, string>) => Promise<Response>,
  { botToken, botId, github }: ActingAs = {},
) => {
  if (github !== undefined) return asRepository(send, github)
  const login = await savedLogin()
  const bot = botId === undefined ? (botToken ?? (await savedBotToken())) : undefined
  const access = await accessHeaders()
  const request = (current: Login) =>
    send(current.resource, {
      authorization: `Bearer ${current.access_token}`,
      ...(bot === undefined ? {} : { 'x-discord-bot-token': bot }),
      ...access,
    })
  let current = login
  if (current.refresh_token && current.expires_at - now() < REFRESH_EARLY_SECONDS)
    // The current grant still works until the relay rejects it, so an early failure can wait.
    current = await refresh(current).catch(() => current)
  let response = await request(current)
  if (
    response.status === 401 &&
    current.refresh_token &&
    response.headers.get('www-authenticate')?.includes('error="invalid_token"')
  )
    response = await request(await refresh(current))
  if (response.status === 401)
    throw new SignInError('Discord login expired. Run the login helper again.')
  if (response.status === 403)
    throw new RelayError(refused(await refusalOf(response), bot !== undefined))
  return response
}

/** How one MCP request differs from the bridge's own. */
export interface McpRequestOptions extends ActingAs {
  readonly signal?: AbortSignal | undefined
  /** How long to wait for the answer: two minutes, unless given. */
  readonly timeoutMs?: number | undefined
}

/** A JSON-RPC message to send, as far as it's read here. */
interface OutgoingMessage {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: Readonly<Record<string, unknown>> & {
    readonly arguments?: object
    readonly _meta?: Readonly<Record<string, unknown>>
  }
}

/** Where a request says which protocol version it speaks, from 2026-07-28 on. */
const VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion'
/** The parameter each method's `Mcp-Name` header repeats. */
const NAME_PARAMS = new Map([
  ['tools/call', 'name'],
  ['prompts/get', 'name'],
  ['resources/read', 'uri'],
])
/** What a header holds as it is; anything else goes in base64. */
const HEADER_TEXT = /^(?!=\?base64\?)[!-~](?:[ -~]*[!-~])?$/

/**
 * The headers that say what `message` is. From 2026-07-28 on, each request names its own version, and
 * the relay checks these against its body. An older client agrees on `protocol` once, as it
 * initializes, and its messages name none.
 */
const messageHeaders = (
  { method, params }: OutgoingMessage,
  protocol: string,
): Record<string, string> => {
  const version = params?._meta?.[VERSION_META_KEY]
  if (typeof version !== 'string' || method === undefined)
    return { 'mcp-protocol-version': protocol }
  const name = params?.[NAME_PARAMS.get(method) ?? '']
  return {
    'mcp-protocol-version': version,
    'mcp-method': method,
    ...(typeof name === 'string' && {
      'mcp-name': HEADER_TEXT.test(name)
        ? name
        : `=?base64?${Buffer.from(name).toString('base64')}?=`,
    }),
  }
}

/** `message` with its tool call, if it is one, naming the bot `botId`. */
const namingBot = (message: OutgoingMessage, botId: string) =>
  message.method === 'tools/call'
    ? {
        ...message,
        params: { ...message.params, arguments: { ...message.params?.arguments, bot_id: botId } },
      }
    : message

/**
 * The JSON-RPC error that answers `message` in a refusal's `body`, if it holds one. From 2026-07-28
 * on, an error can come with its own HTTP status, and its code tells the client what to do next, such
 * as which versions to try.
 */
const refusalTo = ({ id }: OutgoingMessage, body: string): McpMessage | undefined => {
  try {
    const answer = JSON.parse(body) as (McpMessage & { readonly jsonrpc?: string }) | null
    return answer?.jsonrpc === '2.0' && answer.error && answer.id === id ? answer : undefined
  } catch {
    return undefined
  }
}

/**
 * Send one MCP `message`, as `protocol` unless it names its own version, and get the messages the
 * relay answers it with.
 */
export const mcpRequest = async (
  message: OutgoingMessage,
  protocol: string,
  { signal, timeoutMs = REQUEST_TIMEOUT_MS, botToken, botId, github }: McpRequestOptions = {},
): Promise<ReadonlyArray<McpMessage>> => {
  const response = await signedIn(
    (resource, headers) =>
      fetch(resource, {
        method: 'POST',
        headers: {
          ...headers,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...messageHeaders(message, protocol),
        },
        body: JSON.stringify(botId === undefined ? message : namingBot(message, botId)),
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      }),
    { botToken, botId, github },
  )
  const body = await response.text()
  if (!response.ok) {
    const refusal = refusalTo(message, body)
    if (refusal !== undefined) return [refusal]
    throw new RelayError(`Discord MCP request failed (HTTP ${response.status}).`)
  }
  if (!body.trim()) return []
  // The hosted relay completes bounded SSE responses before returning them to this client.
  return response.headers.get('content-type')?.includes('text/event-stream')
    ? body
        .split(/\r?\n\r?\n/)
        .map((event) =>
          event
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n'),
        )
        .filter(Boolean)
        .map((data) => JSON.parse(data))
    : [JSON.parse(body)]
}
