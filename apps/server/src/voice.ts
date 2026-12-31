import { type IncomingMessage, STATUS_CODES } from 'node:http'
import type { Duplex } from 'node:stream'
import { type BotRuntimes, MAX_VOICE_MESSAGE_BYTES, parseAudioFormat } from '@textile/bot-host'
import { VOICE_PATH } from '@textile/bot-host/voice-tools'
import { type WebSocket, WebSocketServer } from 'ws'

export { VOICE_PATH, voiceTools } from '@textile/bot-host/voice-tools'

const SNOWFLAKE = /^\d{17,20}$/
const KEEPALIVE_MS = 30_000
/** Who opened a voice socket, and through which client grant, as central checked them. */
const ACTOR_HEADER = 'x-discord-mcp-actor'
const GRANT_HEADER = 'x-discord-mcp-grant'
/**
 * The bot a request acts as when it brings no token, which central checked it may. A bot host reads
 * it only from requests carrying the secret, and only without a token.
 */
export const BOT_HEADER = 'x-discord-mcp-bot'
export const TOKEN_HEADER = 'x-discord-bot-token'
/** How often an open socket's grant is checked again. */
const GRANT_CHECK_MS = 60_000
/** WebSocket's "policy violation", which an agent revoked with its socket open is closed with. */
const REVOKED_CODE = 1008

/**
 * Voice sockets only carry audio in, so TCP keepalive is what notices a peer that vanished without
 * closing, whose socket would otherwise keep its bot online for good.
 */
export const keepAlive = (request: IncomingMessage) =>
  request.socket.setKeepAlive(true, KEEPALIVE_MS)

/** The upgrade request as a fetch `Request`, for the relay's credential checks. */
export const upgradeRequest = (request: IncomingMessage): Request =>
  new Request(new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`), {
    headers: Object.entries(request.headers).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, Array.isArray(value) ? value.join(', ') : value]],
    ),
  })

/** Answer an upgrade request with an ordinary HTTP response and close the connection. */
export const refuseUpgrade = async (socket: Duplex, response: Response) => {
  const body = await response.text()
  const head = [
    `HTTP/1.1 ${response.status} ${STATUS_CODES[response.status] ?? ''}`,
    ...[...response.headers].map(([name, value]) => `${name}: ${value}`),
    `content-length: ${Buffer.byteLength(body)}`,
    'connection: close',
  ]
  socket.end(`${head.join('\r\n')}\r\n\r\n${body}`)
}

/**
 * Takes over a voice socket upgrade whose relay login was already checked. `botId` is the bot the
 * token names; whoever accepts the socket still checks the token with Discord.
 */
export type VoiceUpgrade = (
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  credential: string,
  botId: string,
) => void

export interface VoiceUpgradeOptions {
  readonly bots: Pick<BotRuntimes, 'use' | 'voice'>
  /** Checks the token with Discord: a refusal, or `undefined` once Discord accepts it as `botId`. */
  readonly checkToken: (credential: string, botId: string) => Promise<Response | undefined>
  /**
   * Whether client grant `grantId` is still `userId`'s and not revoked, or undefined while that
   * can't be read. Asked each `grantCheckMs` a socket is open. Without it, a socket outlasts a
   * revoke.
   */
  readonly grantStands?:
    | ((grantId: string, userId: string) => Promise<boolean | undefined>)
    | undefined
  /**
   * Whether Discord still names `userId` as managing the bot, or undefined while it can't say.
   * Asked with `grantStands` of a socket opened without the bot's token.
   */
  readonly manages?: ((botId: string, userId: string) => Promise<boolean | undefined>) | undefined
  /**
   * Whether central's allowlist still names `userId`, or undefined while that can't be read. Asked
   * with `grantStands`.
   */
  readonly allows?: ((userId: string) => Promise<boolean | undefined>) | undefined
  readonly grantCheckMs?: number
}

/**
 * Accepts voice sockets for this process's bots: the query names a server where the bot is in a
 * voice channel and the codec, and Discord accepts the token.
 */
export const createVoiceUpgrade = ({
  bots,
  checkToken,
  grantStands,
  manages,
  allows,
  grantCheckMs = GRANT_CHECK_MS,
}: VoiceUpgradeOptions): VoiceUpgrade => {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_VOICE_MESSAGE_BYTES })

  /**
   * Close `ws` once the grant central admitted it by is revoked or its person is off the allowlist,
   * or, for one opened without the bot's token, once its person no longer manages the bot.
   */
  const closeOnRevoke = (request: IncomingMessage, ws: WebSocket, botId: string) => {
    const { [ACTOR_HEADER]: userId, [GRANT_HEADER]: grantId } = request.headers
    if (grantStands === undefined || typeof userId !== 'string' || typeof grantId !== 'string')
      return
    const byGrant = request.headers[TOKEN_HEADER] === undefined
    const ended = async () =>
      (await grantStands(grantId, userId)) === false ||
      (await allows?.(userId)) === false ||
      (byGrant && (await manages?.(botId, userId)) === false)
    const checks = setInterval(async () => {
      if (!(await ended())) return
      // An agent may leave the close unanswered, so its audio stops here, not once the socket ends.
      ws.removeAllListeners('message')
      ws.resume()
      ws.close(REVOKED_CODE, 'This agent was revoked.')
    }, grantCheckMs)
    ws.once('close', () => clearInterval(checks))
  }

  const admit = async (request: IncomingMessage, credential: string, botId: string) => {
    // The path and query only: central already checked the host.
    const query = new URL(request.url ?? '/', 'http://voice').searchParams
    const guildId = query.get('guild_id') ?? ''
    const format = parseAudioFormat(query)
    const invalid = (description: string) =>
      Response.json(
        { error: 'invalid_request', error_description: description },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      )
    if (!SNOWFLAKE.test(guildId)) return invalid('guild_id must be a server ID.')
    if (typeof format === 'string') return invalid(format)
    const refused = await checkToken(credential, botId)
    if (refused !== undefined) return refused
    // Opening the socket counts as an agent call.
    void bots.use(botId, credential)
    const voice = bots.voice(botId)
    if (voice?.joined(guildId) !== true) {
      return Response.json(
        {
          error: 'not_joined',
          error_description: 'Join a voice channel in this server with discord_voice_join first.',
        },
        { status: 409, headers: { 'cache-control': 'no-store' } },
      )
    }
    return { voice, guildId, format }
  }

  return (request, socket, head, credential, botId) => {
    keepAlive(request)
    admit(request, credential, botId).then(
      (admitted) => {
        if (admitted instanceof Response) return refuseUpgrade(socket, admitted)
        sockets.handleUpgrade(request, socket, head, (ws) => {
          const { voice, guildId, format } = admitted
          closeOnRevoke(request, ws, botId)
          if (!voice.attach(guildId, ws, format)) ws.close(1000, 'The bot left the voice channel.')
        })
      },
      () => socket.destroy(),
    )
  }
}
