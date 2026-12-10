import { Redacted } from 'effect'
import { expect, it } from 'vitest'
import { community, loginConfig } from '../../../packages/login/test/fake-discord.ts'
import worker, { type Env } from '../src/index.ts'

const env = (origin: string): Env => ({
  PUBLIC_BASE_URL: origin,
  DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
  DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
  OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
  DISCORD_OAUTH_ALLOWED_USER_IDS: '234567890123456789',
  DISCORD_COMMUNITY_GUILD_ID: community.guildId,
  DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
  DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
  // Reading issuer metadata never touches the waitlist.
  WAITLIST: {
    prepare: () => {
      throw new Error('The waitlist is not used here.')
    },
  },
})

const issuer = async (bindings: Env) => {
  const metadata = await worker.fetch(
    new Request(`${bindings.PUBLIC_BASE_URL}/.well-known/oauth-authorization-server`),
    bindings,
    { waitUntil: () => {} },
  )
  return ((await metadata.json()) as { issuer: string }).issuer
}

it('rebuilds its login when a binding changes in the same isolate', async () => {
  expect(await issuer(env('https://textile.cx'))).toBe('https://textile.cx')
  expect(await issuer(env('https://auth.test'))).toBe('https://auth.test')
})

it('serves issuer metadata with an explicitly empty allowlist', async () => {
  const origin = 'http://localhost:8788'
  expect(await issuer({ ...env(origin), DISCORD_OAUTH_ALLOWED_USER_IDS: '' })).toBe(origin)
})
