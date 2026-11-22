import { DiscordRest } from '@discord-mcp/discord-api/relay'
import { Effect, Layer } from 'effect'
import { describe, expect, it } from 'vitest'
import { createRelay } from '../src/relay.ts'
import { BOT_ID, botToken, config, discordOAuth, executor, login } from './login-fixture.ts'

// The sign-in itself is tested in packages/login. These cover central's use of it: the OAuth routes
// it still serves, and the relay token every `/mcp` request needs beside its bot token.

const execute = executor(() =>
  Layer.succeed(DiscordRest)({
    raw: undefined as never,
    request: () => Effect.succeed({ id: BOT_ID, bot: true }),
  }),
)
const mcp = (token?: string) =>
  new Request('https://relay.test/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-method': 'tools/list',
      'mcp-protocol-version': '2026-07-28',
      'x-discord-bot-token': botToken(),
      origin: 'https://relay.test',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })

describe('Discord login for the relay', () => {
  it('advertises OAuth discovery and requires a human login in addition to a bot token', async () => {
    const oauth = discordOAuth()
    const relay = createRelay(config, execute, oauth.fetch)
    const missing = await relay.fetch(mcp())
    expect(missing.status).toBe(401)
    expect(missing.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate')
    expect(missing.headers.get('access-control-allow-origin')).toBe('https://relay.test')
    const preflight = await relay.fetch(
      new Request('https://relay.test/mcp', {
        method: 'OPTIONS',
        headers: { origin: 'https://relay.test' },
      }),
    )
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Discord-Bot-Token')
    expect(missing.headers.get('www-authenticate')).toContain(
      'https://relay.test/.well-known/oauth-protected-resource/mcp',
    )
    expect(oauth.calls).toHaveLength(0)
    const metadata = await relay.fetch(
      new Request('https://relay.test/.well-known/oauth-protected-resource/mcp'),
    )
    expect(await metadata.json()).toMatchObject({
      resource: 'https://relay.test/mcp',
      authorization_servers: ['https://relay.test'],
    })
    const { tokens } = await login(relay)
    const accepted = await relay.fetch(mcp(tokens.access_token))
    expect(accepted.status).toBe(200)
    const body = await accepted.text()
    expect(body).toContain('discord_api_read')
    expect(body).not.toContain('private-')
    expect(accepted.headers.get('mcp-session-id')).toBeNull()
    expect(accepted.headers.get('cache-control')).toBe('no-store')
  })

  it('refuses a relay token whose human the allowlist no longer names', async () => {
    const oauth = discordOAuth()
    const { tokens } = await login(createRelay(config, execute, oauth.fetch))
    const restricted = createRelay(
      { ...config, login: { ...config.login, allowedUserIds: ['345678901234567890'] } },
      execute,
      oauth.fetch,
    )
    const denied = await restricted.fetch(mcp(tokens.access_token))
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ error: 'access_denied' })
    expect(denied.headers.get('www-authenticate')).toBeNull()
    expect(denied.headers.get('cache-control')).toBe('no-store')
  })
})
