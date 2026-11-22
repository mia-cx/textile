# @discord-mcp/auth-server

The auth server: Textile's OAuth server as a Cloudflare Worker, on `textile.cx` beside the site (`apps/web`). It
serves client registration (`/register`), the redirect to Discord (`GET /authorize`), Discord's callback
(`/auth/discord/callback`), where a third-party client's person confirms it (`POST /authorize`), `/token`, and `/.well-known/oauth-authorization-server`. It checks the allowlist and puts
everyone who signs in on the waitlist in the Textile Discord server. It also saves each of them in the `WAITLIST`
database with the email Discord gives, so Textile can email them once when they get access. Everything else answers 404: `/mcp` and its
protected-resource metadata belong to central, which checks the relay tokens this Worker issues.

The sign-in itself is `packages/login`, the same code central serves on staging. Its tests run there, and
`test/auth-server.test.ts` runs this Worker in workerd, as wrangler bundles it, with Discord faked.

## Settings

| Setting | Kind | Purpose |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | var | The issuer's origin, `https://textile.cx`. Discord's redirect is this plus `/auth/discord/callback`. |
| `DISCORD_OAUTH_CLIENT_ID` | var | The Discord application people sign in with. |
| `DISCORD_COMMUNITY_GUILD_ID` | var | The Textile Discord server everyone who signs in joins. |
| `DISCORD_COMMUNITY_WAITLIST_ROLE_ID` | var | The role they join it with. |
| `DISCORD_COMMUNITY_DEFAULT_ROLE_IDS` | var | Optional. Comma-separated role IDs everyone also gets when they join: the server's divider roles. |
| `DISCORD_OAUTH_CLIENT_SECRET` | secret | The application's OAuth client secret. |
| `OAUTH_ENCRYPTION_KEY` | secret | `openssl rand -base64 32`. Rotating it voids every relay credential, so MCP clients sign in again. The website's sessions use the site's own `SESSION_KEY`; rotate that to sign everyone out of the site. |
| `DISCORD_OAUTH_ALLOWED_USER_IDS` | secret | Comma-separated Discord user IDs. Empty lets nobody in. A secret, so user IDs stay out of Git. |
| `DISCORD_COMMUNITY_BOT_TOKEN` | secret | The bot token of the same Discord application, which adds people to the server. |
| `WAITLIST` | D1 binding | The `textile-waitlist` database: each person's Discord user ID, the email Discord gave (or null), and when they first signed in. `migrations/` sets it up. A failed write is logged, without the email, and never blocks sign-in. |

The community settings go together: all three, or none to sign people in without the waitlist. The default roles
are optional and need all three.

## Run it

```sh
cp apps/auth/.dev.vars.example apps/auth/.dev.vars   # then fill it in
corepack pnpm build                                  # packages/login, which the Worker bundles
cd apps/auth
pnpm exec wrangler d1 migrations apply textile-waitlist --local  # the local WAITLIST database, under .wrangler
pnpm dev                                             # wrangler dev, at http://localhost:8788
```

Point the site at it with `AUTH_URL=http://localhost:8788` in `apps/web/.dev.vars`, and add
`http://localhost:8788/auth/discord/callback` to the Discord application's redirects.

## Deploy

Follow [the deploy steps in docs/operating.md](../../docs/operating.md#the-auth-server-and-the-site-on-cloudflare).
textile.cx's own values and release process are in [ops/production.md](../../ops/production.md).
