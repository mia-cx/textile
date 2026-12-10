/**
 * The MCP tools central runs itself, on Cloudflare: the Discord API tools, whose calls go to the
 * bot's `Bot` object in the broker, which holds the bot's one rate limiter. Every other MCP message
 * still goes to the bot host that owns the bot. Loaded only when `TOOLS_ON_WORKER` is `on`, so the
 * auth server alone never evaluates it. apps/docs/research/central-on-workers.md has the design.
 */

import validators from 'textile:body-validators'
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { authorizeWithPrincipal, type Principal, registerTools } from '@textile/core'
import { BodyValidators, DiscordRest, relayTools } from '@textile/discord-api/relay'
import {
  type RemoteAnswer,
  type RemoteCall,
  remoteDiscordRest,
  restErrorOf,
} from '@textile/discord-api/remote'
import { Effect, Layer, ManagedRuntime } from 'effect'

/** What central calls on a bot's `Bot` object in the broker (`apps/broker`). */
export interface AgentBroker {
  verifyAgent(botId: string, token: string): RemoteAnswer
  agent(botId: string, token: string, call: RemoteCall): RemoteAnswer
}

/** The tools this Worker answers `tools/call` for. */
export const TOOL_NAMES: ReadonlySet<string> = new Set(relayTools.map((tool) => tool.name))

/** Who an agent's calls run as: the request's bot, with every scope the relay grants. */
const PRINCIPAL: Principal = {
  id: 'request-bot',
  kind: 'discord-bot',
  scopes: new Set(['mcp:read', 'mcp:write', 'mcp:destructive', 'bot:admin']),
}

/** Built once per isolate: the catalog, and request body validators compiled at build time. */
const shared = Layer.mergeAll(
  Layer.succeed(OperationCatalog)(
    Effect.runSync(Effect.provide(OperationCatalog, OperationCatalog.layer)),
  ),
  Layer.succeed(BodyValidators)(validators),
)

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })

const invalidBot = () =>
  json(403, {
    error: 'invalid_bot_token',
    error_description: 'Supply a valid bot token in X-Discord-Bot-Token.',
  })

/**
 * Why Discord refused the agent's token, as a bot host answers it: a bad token is 403, a rate
 * limit 429 with when to retry, and anything else 502.
 */
const refusal = (encoded: unknown) => {
  const error = restErrorOf(encoded)
  if (error._tag === 'DiscordApiError' && error.httpStatus === 401) return invalidBot()
  if (error._tag === 'DiscordRateLimitError') {
    return json(
      429,
      { error: 'discord_rate_limited' },
      { 'retry-after': String(Math.ceil(error.retryAfterMs / 1000)) },
    )
  }
  return json(502, { error: 'discord_unavailable' })
}

/**
 * Run one MCP request as the bot `token` names, as a bot host runs it: Discord checks the token
 * first, and every Discord call goes through `bot`.
 */
export const runTools = async (
  request: Request,
  bot: DurableObjectStub<AgentBroker>,
  botId: string,
  token: string,
): Promise<Response> => {
  const verified = await bot.verifyAgent(botId, token).catch(() => undefined)
  if (verified === undefined) {
    return json(503, { error: 'broker_unavailable' }, { 'retry-after': '1' })
  }
  if (!verified.ok) return refusal(verified.error)
  const runtime = ManagedRuntime.make(
    Layer.merge(
      shared,
      Layer.succeed(DiscordRest)(remoteDiscordRest((call) => bot.agent(botId, token, call))),
    ),
  )
  const mcp = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'textile', version: '0.1.0' })
      registerTools({
        server,
        tools: relayTools,
        selection: { toolsets: new Set(['operator', 'api']), enabledGates: new Set(['always']) },
        runtime,
        authorize: authorizeWithPrincipal(() => Effect.succeed(PRINCIPAL)),
        authProfile: 'bot',
      })
      return server
    },
    { legacy: 'stateless', maxSubscriptions: 0 },
  )
  try {
    const response = await mcp.fetch(request)
    // Complete the bounded response before releasing the runtime, as a bot host does.
    const body = await response.arrayBuffer()
    const headers = new Headers(response.headers)
    headers.set('cache-control', 'no-store')
    return new Response(body.byteLength === 0 ? null : body, { status: response.status, headers })
  } catch {
    return json(502, { error: 'request_failed' })
  } finally {
    await mcp.close()
    await runtime.dispose()
  }
}
