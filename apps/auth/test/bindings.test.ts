import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Redacted } from 'effect'
import { expect, it, vi } from 'vitest'
import { unstable_readConfig } from 'wrangler'
import { community, loginConfig } from '../../../packages/login/test/fake-discord.ts'
import worker, { type Env } from '../src/index.ts'

// Only workerd has this module, and nothing here outlives its request.
vi.mock('cloudflare:workers', () => ({ waitUntil: () => {} }))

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
  SIGN_INS_PER_CALLER: { limit: async () => ({ success: true }) },
  SERVERS_PER_PERSON: { limit: async () => ({ success: true }) },
  REFUSED_PER_REPOSITORY: { limit: async () => ({ success: true }) },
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

// Bot hosts' Tunnel hostnames are in the Worker's own zone, where a fetch would otherwise go straight to the origin
// and skip the Access application that checks central's service token.
it.each(['staging', 'production'])(
  'sends its fetches in through Cloudflare’s front door on %s',
  (environment) => {
    const config = unstable_readConfig({
      config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
      env: environment,
    })
    expect(config.compatibility_flags).toContain('global_fetch_strictly_public')
  },
)

it('serves issuer metadata with an explicitly empty allowlist', async () => {
  const origin = 'http://localhost:8788'
  expect(await issuer({ ...env(origin), DISCORD_OAUTH_ALLOWED_USER_IDS: '' })).toBe(origin)
})

const configOf = (worker: string, environment: string) =>
  unstable_readConfig({
    config: fileURLToPath(new URL(`../../../${worker}/wrangler.jsonc`, import.meta.url)),
    env: environment,
  })

// Both sides hash these names to pick each bot's owner, so a name on one side alone sends bots to the wrong host.
it.each(['staging', 'production'])('names the same bot hosts as GKE on %s', (environment) => {
  const { BOT_HOSTS } = configOf('apps/auth', environment).vars as { BOT_HOSTS: object }
  const patch = readFileSync(
    new URL(`../../../deploy/${environment}/bot-host.yaml`, import.meta.url),
    'utf8',
  )
  const [, listed] = patch.match(/value: BOT_HOSTS\n[^-]*- op: replace\n.*\n\s+value: (\S+)/) ?? []
  expect(Object.keys(BOT_HOSTS)).toEqual(listed?.split(','))
})

it.each([
  'apps/auth',
  'apps/web',
  'apps/broker',
  'apps/dispatch',
  'apps/bundler',
  'packages/storage',
])("binds nothing of staging's in production's %s", (worker) => {
  const { name, vars, routes, services, d1_databases, durable_objects, dispatch_namespaces } =
    configOf(worker, 'production')
  const production = JSON.stringify([
    name,
    vars,
    routes,
    services,
    d1_databases,
    durable_objects,
    dispatch_namespaces,
  ])
  expect(name).toMatch(/-production$/)
  expect(production).not.toContain('staging')
})

// A path without a route falls through to the site, which answers 404.
it('takes every path central serves on textile.cx', () => {
  const patterns = ['apps/auth', 'apps/dispatch'].flatMap((worker) =>
    (configOf(worker, 'production').routes ?? []).map((route) =>
      typeof route === 'string' ? route : route.pattern,
    ),
  )
  const routed = (url: string) =>
    patterns.some((pattern) =>
      pattern.endsWith('*') ? url.startsWith(pattern.slice(0, -1)) : url === pattern,
    )
  for (const path of [
    '/register',
    '/token',
    '/authorize?client_id=x',
    '/auth/discord/callback?code=x',
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-protected-resource/mcp',
    '/mcp',
    '/voice?guild_id=1',
    '/health/ready',
    '/workflows/1/name',
  ])
    expect(routed(`textile.cx${path}`), path).toBe(true)
  // The site's own.
  for (const path of ['/', '/auth/callback?code=x', '/dashboard', '/docs'])
    expect(routed(`textile.cx${path}`), path).toBe(false)
})
