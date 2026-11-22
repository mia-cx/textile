import { Redacted } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { unstable_startWorker } from 'wrangler'
import {
  beginLogin,
  community,
  discordOAuth,
  finishLogin,
  login,
  loginConfig,
} from '../../../packages/login/test/fake-discord.ts'

/**
 * The auth server as wrangler bundles it, running in workerd. Only Discord is faked: every request
 * the Worker sends out reaches `oauth`.
 */
const ORIGIN = 'https://textile.cx'
const ALLOWED = '234567890123456789'
const UNLISTED = '345678901234567890'

const oauth = discordOAuth()
oauth.state.scope = 'identify guilds.join'
let worker: Awaited<ReturnType<typeof unstable_startWorker>>

/** The fake's requests and answers are Node's; the Worker's are Miniflare's. */
const plain = async (request: { method: string; headers: Headers; text(): Promise<string> }) => ({
  method: request.method,
  headers: Object.fromEntries(request.headers),
  ...(['GET', 'HEAD'].includes(request.method) ? {} : { body: await request.text() }),
})

const authServer = {
  fetch: async (request: Request) => {
    const response = await worker.fetch(request.url, {
      ...(await plain(request)),
      redirect: 'manual',
    })
    return new Response(response.body, response)
  },
}

beforeAll(async () => {
  const text = (value: string) => ({ type: 'plain_text', value }) as const
  const secret = (value: string) => ({ type: 'secret_text', value }) as const
  worker = await unstable_startWorker({
    config: new URL('../wrangler.jsonc', import.meta.url).pathname,
    bindings: {
      PUBLIC_BASE_URL: text(ORIGIN),
      DISCORD_OAUTH_CLIENT_ID: text(loginConfig.clientId),
      DISCORD_OAUTH_CLIENT_SECRET: secret(Redacted.value(loginConfig.clientSecret)),
      OAUTH_ENCRYPTION_KEY: secret(Redacted.value(loginConfig.encryptionKey)),
      DISCORD_OAUTH_ALLOWED_USER_IDS: secret(ALLOWED),
      DISCORD_COMMUNITY_GUILD_ID: text(community.guildId),
      DISCORD_COMMUNITY_BOT_TOKEN: secret(Redacted.value(community.botToken)),
      DISCORD_COMMUNITY_WAITLIST_ROLE_ID: text(community.waitlistRoleId),
    },
    dev: {
      server: { port: 0 },
      // As on Cloudflare, the Worker sees https:// URLs and Origin headers, not wrangler's local http.
      origin: { secure: true, hostname: new URL(ORIGIN).hostname },
      inspector: false,
      watch: false,
      outboundService: async (request) => oauth.fetch(request.url, await plain(request)),
    },
  })
}, 60_000)

afterAll(() => worker?.dispose())

describe('The auth server in workerd', () => {
  it('signs an allowed person in through Discord, adding them to the waitlist', async () => {
    const { tokens, discordUrl } = await login(authServer, ORIGIN)
    expect(discordUrl.searchParams.get('scope')).toBe('identify guilds.join')
    expect(discordUrl.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/auth/discord/callback`)
    expect(tokens.access_token).not.toContain('private-')
    expect(oauth.members.get(ALLOWED)).toEqual(new Set([community.waitlistRoleId]))
  })

  it('turns away someone the allowlist doesn’t name, after adding them to the waitlist', async () => {
    oauth.state.userId = UNLISTED
    const { destination } = await finishLogin(authServer, await beginLogin(authServer, ORIGIN))
    expect(destination.searchParams.get('error')).toBe('access_denied')
    expect(destination.searchParams.get('waitlist')).toBe('joined')
    expect(destination.searchParams.has('code')).toBe(false)
    expect(oauth.members.get(UNLISTED)).toEqual(new Set([community.waitlistRoleId]))
  })

  it('serves its issuer metadata, and leaves `/mcp` and its metadata to central', async () => {
    const metadata = await authServer.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
    )
    expect(await metadata.json()).toMatchObject({
      issuer: ORIGIN,
      token_endpoint: `${ORIGIN}/token`,
    })
    for (const path of ['/mcp', '/.well-known/oauth-protected-resource/mcp', '/'])
      expect((await authServer.fetch(new Request(`${ORIGIN}${path}`))).status).toBe(404)
  })
})
