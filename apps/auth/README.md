# @textile/auth-server

The auth server: Textile's OAuth server as a Cloudflare Worker, on `textile.cx` beside the site (`apps/web`). It
serves client registration (`/register`), the redirect to Discord (`GET /authorize`), Discord's callback
(`/auth/discord/callback`), where a third-party client's person confirms it (`POST /authorize`), `/token`, and `/.well-known/oauth-authorization-server`. It checks the allowlist and puts
everyone who signs in on the waitlist in the Textile Discord server. It also saves each of them in the `WAITLIST`
database with the email Discord gives, so Textile can email them once when they get access. Everything else answers 404.

With `BOT_HOSTS` set, it is central too: it serves `/mcp`, its protected-resource metadata, `/voice`,
`/workflows/*`, and `/health/*`. Each `/mcp` request and voice socket is checked as central checks it (the relay
token, the allowlist, `Origin`, and the bot token's shape), recorded in storage so bot hosts bring the bot online, and
forwarded through the Cloudflare Tunnel to the bot host that owns the bot. A voice socket's upgrade is answered by that
host, and its WebSocket is joined to the agent's as it is. A workflow route needs no login: it is read and bounded
here, then sent to the owner, until the dispatch Worker takes the route. The Worker holds no bot tokens.
[Central on Workers](../docs/research/central-on-workers.md) has the design.

`env.production` and `env.staging` are both central. The sign-in itself is `packages/login`. Its tests run there.
`test/auth-server.test.ts` runs this Worker in workerd, as wrangler bundles it, with Discord faked, and
`test/central.test.ts` runs its staging build with fake bot hosts behind it.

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
| `DISCORD_COMMUNITY_BOT_TOKEN` | secret | The bot token of the same Discord application, which adds people to the server. That application's owner, or its team's owner, can open `/dashboard/usage`: how much Textile is used, as totals. |
| `WAITLIST` | D1 binding | Optional. The `textile-waitlist` database: each person's Discord user ID, the email Discord gave (or null), and when they first signed in. `migrations/` sets it up. A failed write is logged, without the email, and never blocks sign-in. Without it, sign-in saves no emails. |
| `SIGN_INS_PER_CALLER` | rate limit | How many requests one caller may make to the four sign-in paths. |
| `SERVERS_PER_PERSON` | rate limit | How many requests one person may make about their servers and the settings in them, which ask Discord as the bots there. Only central uses it. |

The community settings go together: all three, or none to sign people in without the waitlist. The default roles
are optional and need all three.

Central's settings, all optional; `BOT_HOSTS` turns central on:

| Setting | Kind | Purpose |
| --- | --- | --- |
| `BOT_HOSTS` | var | A JSON object: each bot host's name, exactly as the bot hosts' own `BOT_HOSTS` lists it, to the URL this Worker reaches it at through the Tunnel. Both sides hash the same names, so they agree on each bot's owner. |
| `BOT_HOST_SECRET` | secret | Required with `BOT_HOSTS`: the secret bot hosts check central's requests by. |
| `BOT_HOST_ACCESS_CLIENT_ID`, `BOT_HOST_ACCESS_CLIENT_SECRET` | secret | Together: the Cloudflare Access service token guarding the bot hosts' Tunnel hostnames. |
| `ALLOWED_ORIGINS` | var | Comma-separated browser origins, besides `PUBLIC_BASE_URL`'s, that may call `/mcp` and `/voice`. |
| `STORAGE`, `STORAGE_SECRET` | service binding, secret | Together: the storage Worker, where each agent call is recorded so bot hosts bring its bot online, and each agent a person connects is kept, so they can revoke it. Setting them has every agent and site session signed in before sign in once more. |
| `TOOLS_ON_WORKER` | var | Which MCP messages run in this Worker rather than on the bot's owner. `all`: every message but a voice tool's call, scripts and workflows included. `off`, or unset: none. |
| `BOT` | Durable Object binding | Required unless `TOOLS_ON_WORKER` is `off`: the broker's `Bot` class (`apps/broker`), one object per bot, which checks the agent's token with Discord, voice included, within a limit per person, makes the tools' calls on the bot's rate limiter, and seals workflow secrets. |
| `BUNDLER`, `BUNDLER_SECRET` | service binding, secret | Required with `TOOLS_ON_WORKER` all: the bundling Worker (`apps/bundler`), which compiles scripts and bundles and scans workflows. |
| `DISPATCH`, `DISPATCH_SECRET` | service binding, secret | Required with `TOOLS_ON_WORKER` all: the dispatch Worker (`apps/dispatch`), which runs scripts and publish probes, uploads enabled revisions, and serves bots' databases. |
| `ACTIVITY_HOST` | var | With `TOOLS_ON_WORKER` all: the dispatch Worker's hostname for Discord Activities, where it serves them. |

The build (`build` in `wrangler.jsonc`) compiles every request body's validator ahead of time into `.generated/`,
which the tools import as `textile:body-validators`, since Workers refuse code generated at run time.
`test/tools.test.ts` runs the Discord API tools with the broker, both as wrangler bundles them, against a fake
Discord; `test/tools-all.test.ts` runs every tool, with the storage Worker too and stand-ins for the bundling and
dispatch Workers.

## Run it

```sh
cp apps/auth/.dev.vars.example apps/auth/.dev.vars   # then fill it in
cd apps/auth
pnpm exec wrangler d1 migrations apply textile-waitlist --local  # the local WAITLIST database, under .wrangler
pnpm dev                                             # builds the packages it imports, then wrangler dev at http://localhost:8788
```

Point the site at it with `AUTH_URL=http://localhost:8788` in `apps/web/.dev.vars`, and add
`http://localhost:8788/auth/discord/callback` to the Discord application's redirects.

## Deploy

Follow [the deploy steps in the operating guide](../docs/content/operating.md#the-auth-server-and-the-site-on-cloudflare).
textile.cx's own values and release process are in [ops/production.md](../../ops/production.md).
