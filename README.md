# Textile

<a href="https://0rwx.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://0rwx.com/static/AI-W-dark.svg">
    <img alt="AI:W" src="https://0rwx.com/static/AI-W-light.svg" height="48">
  </picture>
</a>

A Discord HTTP API relay over MCP. Log in with Discord OAuth and choose your own
bots, or supply a bot's token. Every tool call acts as one of them under Discord's bot permissions.

## Connect

Ask your relay operator for its MCP URL and access. This repository does not
publish a hosted endpoint.

Follow [Agent setup and OAuth login](./apps/docs/content/connecting.md) for Claude Code, Codex,
Devin, Cursor, and other MCP clients. One browser login can serve all agents under the
same OS account. The helpers need Node.js 24+
but no dependency installation. They are not published to npm.

### Authentication

Every HTTP MCP request, initialization and tool discovery included, carries the login:

```http
Authorization: Bearer YOUR_RELAY_OAUTH_ACCESS_TOKEN
```

Where central runs on Cloudflare with the storage Worker and runs the tools itself, the login names
the bots its human chose, and requests need nothing more. The single process and the Node central
below keep no such choice, so each request to them also carries its bot's token, as
`X-Discord-Bot-Token: YOUR_DISCORD_BOT_TOKEN`. It works on Cloudflare too.
[Security](./apps/docs/content/security.md) says how each request is checked.

Read `access_token` from the helper's credential file for the bearer header.
Do not append the bot token to it. The custom header has the same transport
protection as bearer auth over HTTPS. Redact both headers in clients and proxies.
Neither credential belongs in a URL, tool argument, or ordinary signed JWT.

The relay checks the OAuth grant with Discord's `GET /oauth2/@me` on every request.
It checks a supplied bot token with `GET /users/@me`, uses it for the request,
and releases the request's client. Raw Discord OAuth tokens and user-account
tokens are not accepted as MCP bearer credentials.

OAuth requests `identify`, plus `guilds.join` when a
[community server](./apps/docs/content/operating.md#community-server-and-waitlist) is set, and
`guilds` when someone signs in to the site. Operators can restrict access with
`DISCORD_OAUTH_ALLOWED_USER_IDS`; unlisted accounts cannot finish login or use
previously issued credentials, unless they joined by an
[invite link](./apps/docs/content/operating.md#invite-links). Without that restriction, any Discord
human may sign in.
Login does not prove bot ownership or restrict a bot to that human's guild permissions.
Possession of a valid bot token grants that bot's existing authority.

No local accounts, PATs, stored OAuth profiles, database, Gateway connection,
background jobs, or stored bot credentials are required. [Bot hosting](#bot-hosting)
adds a database and stored, encrypted bot tokens. The client holds an
encrypted, audience-bound relay credential enclosing its Discord login grant.
Authentication results and Discord responses are not cached. Responses use
`Cache-Control: no-store`. Revoking Discord authorization blocks the next request.

Access credentials expire with the Discord grant, capped at seven days. The
token response also carries a `refresh_token`: an encrypted envelope around
Discord's refresh token, bound to the human and the client ID. Refreshing at
`/token` rotates both credentials and revokes the previous access credential.
Discord rejects a reused refresh token, which the relay reports as `invalid_grant`:
sign in again. Refresh rechecks the allowlist, works after the client's 30-day
registration expires, and lapses after 30 days unused.

Refresh revokes every copy of the previous login, so each machine needs its own
sign-in. The stdio bridge refreshes a day before expiry and after a rejected
access credential, and bridges sharing one login file take turns through a lock.
Authorization codes also enclose Discord's refresh token, and redeeming one
rotates it, so Discord rejects a replayed code. No login state lives in memory:
any replica can finish any login, and restarts preserve logins in progress.

The executable serves MCP revision `2026-07-28` without an initialization handshake
or sessions. Older MCP clients can use the SDK's stateless compatibility path.
Both paths require OAuth and a bot token on every HTTP request to it.

## Tools

| Tool | Purpose |
| --- | --- |
| `discord_api_search` | Find bot-authenticated operations and their Discord permission requirements. |
| `discord_api_describe` | Read an operation's parameters, request body schema, and permission requirements. |
| `discord_api_read` | Execute read operations. |
| `discord_api_write` | Execute create/update operations. |
| `discord_api_destructive` | Execute deletes and other destructive operations. |
| `discord_api_admin` | Change bot/application settings and commands. |
| `discord_guild_get` | Read a guild with a compact, typed result. |
| `discord_permissions_explain` | Diagnose effective guild/channel permissions. |
| `discord_script_run` | Run one-off discord.js code as the bot, checked against its grants. |
| `discord_workflow_publish` | Store a new revision of a workflow: discord.js code that runs on Gateway events and HTTP requests. |
| `discord_workflow_list` | List the bot's workflows, what each runs with, and who changed them. |
| `discord_workflow_enable` | Run a workflow revision on the bot's events and route, and show its grants. |
| `discord_workflow_disable` | Stop running a workflow. |
| `discord_workflow_delete` | Delete a workflow, its revisions, its state, and its logs. |
| `discord_workflow_logs` | Read the bot's recent workflow runs: outcomes, errors, and console output. |
| `discord_secret_set` | Store a secret the bot's workflows can read, encrypted at rest. |
| `discord_secret_delete` | Delete one of the bot's workflow secrets. |
| `discord_secret_list` | List the bot's workflow secrets by name and when each was set. |
| `discord_database_query` | Run SQL against the bot's D1 database: reads at once, writes only after a preview. Needs workflows on Workers for Platforms. |
| `discord_voice_join` | Join a voice channel to play audio there, and optionally hear it. [Bot hosting](#bot-hosting) only. |
| `discord_voice_leave` | Leave a server's voice channel. Bot hosting only. |

The catalog covers the vendored specification's 250 operations. The relay exposes
bot-authenticated, non-credential operations. OAuth-only endpoints and operations
requiring separate credentials are unavailable. Use search and describe to find
the supported operation and its input schema.

Arguments are validated locally before execution. Destructive and admin calls act
directly under the supplied bot's Discord permissions, with no preview-token
sessions; only [scripts and workflows](#scripts-and-workflows) carry server-side grants. Voice
is relayed, never stored, and the relay runs no agent conversations.

Calls currently accept JSON payloads. Multipart file upload is not implemented.
Discord rate limits and API errors are returned to the caller; the HTTP relay
disables automatic retries and rate-limit waits.

## Scripts and workflows

`discord_script_run` runs discord.js once in a sandboxed [workerd](https://github.com/cloudflare/workerd)
isolate, so many Discord calls cost one tool call. Workflows are published discord.js code that
runs as the bot on Gateway events, slash commands, cron schedules, and inbound HTTP requests while
no agent is connected. Both declare grants: the catalog operations they may call and the hosts
they may reach. Read [Scripts and workflows](./apps/docs/content/workflows.md) for triggers, dependencies,
state, logs, and limits. Workflow tools need [bot hosting](#bot-hosting).

## Permission metadata

Search and describe return each operation's `permissions`: the Discord permission
names it needs, whether Discord evaluates them for the guild or a channel, and the
path parameter or lookup that identifies it. Entries also record alternatives such
as message authorship, requirements that depend on the request, and role-hierarchy
rules. `none` means Discord requires no permission; `unknown` means Discord does not
document the route.

This relay reports the metadata but does not enforce it: Discord still checks every
call against the bot. A relay acting for a person can import the table with the
catalog and the effective-permission resolver, then re-check each call against that
person's permissions:

```ts
import { computeEffectivePermissions, requiredPermissions } from '@mia-cx/discord-catalog'
```

[`@mia-cx/discord-catalog`](./packages/discord-catalog) runs in Node and in Cloudflare
Workers without `nodejs_compat`; `pnpm package:verify` proves it from the packed
tarball. Read the evaluation rules
in [`required-permissions.ts`](./packages/discord-catalog/src/required-permissions.ts):
a consumer that skips a condition it cannot verify stays stricter than the rule.

The table and resolver are not a complete authorization engine for a person. The
consumer must also enforce timeouts, private-thread membership, and the `only` and
`when` conditions, and filter guild-wide responses, which return what the bot can
see. Rendering permissions such as `EmbedLinks` are not listed, so content renders
with the bot's permissions.

Discord's OpenAPI specification has no permission data, so the table is written by
hand from [Discord's developer documentation](https://docs.discord.com/developers).
Each entry cites its sources, and `permissionSources` records the documentation
commit last checked. `pnpm spec:check` fails until every cataloged operation has
a well-formed entry.

## Run from source

Requires Node.js 24.9+ and the pnpm version pinned in `package.json`. The install also
builds the voice codec, `@discordjs/opus`, from source, so it needs Python 3, `make`, and a
C++ compiler, even with voice unused: `python3 make g++` on Debian or Ubuntu, or the Xcode
Command Line Tools on macOS.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm start
```

HTTP defaults to `127.0.0.1:3000`. It requires the OAuth settings below,
not a `DISCORD_TOKEN`: callers supply their own bot tokens.

For a local stdio client, supply its bot token in the child process environment:

```sh
MCP_TRANSPORT=stdio DISCORD_TOKEN=YOUR_DISCORD_BOT_TOKEN node apps/server/dist/bin.js
```

Local stdio does not require OAuth. It keeps the caller's token for the process
lifetime and uses the same tools, without a database or background processes.
Stdout is reserved for JSON-RPC; logs go to stderr.

## Deploy

Configure one Discord application for the hosted relay, not one per caller:

1. Create or reuse an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Add `https://YOUR_HOST/auth/discord/callback` under OAuth2 redirects.
   Use `http://127.0.0.1:3000/auth/discord/callback` for local development.
3. Set `DISCORD_OAUTH_CLIENT_ID`, `DISCORD_OAUTH_CLIENT_SECRET`, and a stable
   `OAUTH_ENCRYPTION_KEY` generated with `openssl rand -base64 32`.

`docker/compose.yaml` runs one HTTP relay without data volumes.
Set these OAuth values, `PUBLIC_BASE_URL`, and `ALLOWED_HOSTS` using
[docker/.env.example](./docker/.env.example), then run Compose from `docker/`.
Keep the environment file private. Rotating the encryption key invalidates all logins.

| Setting | Default / purpose |
| --- | --- |
| `MCP_TRANSPORT` | `http`; also accepts `stdio`. |
| `MCP_HTTP_HOST` | `127.0.0.1` from source, `0.0.0.0` inside the image. |
| `MCP_HTTP_PORT` | `3000`. |
| `PUBLIC_BASE_URL` | Public HTTPS URL; required for non-loopback binds. |
| `DISCORD_OAUTH_CLIENT_ID` | Required for HTTP. The relay's Discord application ID. |
| `DISCORD_OAUTH_CLIENT_SECRET` | Required for HTTP. The application's OAuth client secret. |
| `DISCORD_OAUTH_ALLOWED_USER_IDS` | Optional comma-separated Discord user IDs. Unset or `*` allows any human; an empty value denies everyone. |
| `OAUTH_ENCRYPTION_KEY` | Required for HTTP. Stable random 32-byte base64 key for AES-256-GCM credentials. |
| `DISCORD_COMMUNITY_GUILD_ID` | Optional. The [community server](./apps/docs/content/operating.md#community-server-and-waitlist) that everyone who signs in joins. Set all three community settings or none. |
| `DISCORD_COMMUNITY_BOT_TOKEN` | Optional, secret. The bot token of the relay's own Discord application, which adds people to the community server. |
| `DISCORD_COMMUNITY_WAITLIST_ROLE_ID` | Optional. The role the community server gives everyone who signs in. |
| `DISCORD_COMMUNITY_DEFAULT_ROLE_IDS` | Optional. Comma-separated roles the community server also gives everyone who signs in. Needs the three settings above. |
| `ALLOWED_HOSTS` | Comma-separated hostnames; required for non-loopback binds. |
| `ALLOWED_ORIGINS` | Optional additional browser origins. The request origin and configured public origin are accepted. |
| `DISCORD_MCP_REST_TIMEOUT_MS` | `15000`, applied to Discord requests. |
| `STORAGE_URL` | Optional URL of the [storage Worker](./apps/docs/content/operating.md#bot-host-storage-on-cloudflare). Turns on [bot hosting](#bot-hosting) when the allowlist names users. |
| `STORAGE_SECRET` | Required with `STORAGE_URL`. The secret the storage Worker lets bot hosts in with. |
| `BUNDLER_URL` | Optional URL of the [bundling Worker](./apps/docs/content/operating.md#the-bundling-worker-on-cloudflare), which bundles published workflows. Without it, bot hosts bundle them. |
| `BUNDLER_SECRET` | Required with `BUNDLER_URL`. The secret the bundling Worker lets bot hosts in with. |
| `WORKFLOW_DISPATCH_URL` | Optional URL of the dispatch Worker (`apps/dispatch`), which runs agent code as Workers for Platforms user Workers. With it, bot hosts post each workflow event there in order, and each `discord_script_run` script, publish probe, and route request that reaches them, and fire no schedules, which the dispatch Worker's cron trigger fires. So they run no agent code. Without it, as when self-hosting without Workers for Platforms, bot hosts run all of it in workerd. |
| `ACTIVITY_HOST` | Optional hostname on which the dispatch Worker serves workflows' Discord Activities, its own `ACTIVITY_HOST`. With it and `WORKFLOW_DISPATCH_URL`, workflows can carry an Activity, and publishing shows its URL mapping target. Without either, publishing one is refused. |
| `DISPATCH_SECRET` | Required with `WORKFLOW_DISPATCH_URL`. The secret the dispatch Worker lets bot hosts in with. Access, where it guards the dispatch Worker, takes `STORAGE_ACCESS_CLIENT_ID` and `STORAGE_ACCESS_CLIENT_SECRET`. |
| `GATEWAY_CACHE_BYTES` | `4194304` (4 MiB). The most each bot's Gateway cache holds on a bot host, measured as JSON. Workflows' events carry slices of it. `0` turns it off. |
| `TOKEN_VAULT_KEY` | Required for bot hosting. Stable random 32-byte base64 key that encrypts stored bot tokens, workflow secrets, and Gateway sessions. It can hold several keys with commas between: the first encrypts, and all of them decrypt. To [change it](./ops/production.md#changing-the-vault-key) without losing anything, go from `old` to `old,new`, `new,old`, then `new`, restarting every bot host at each step. |
| `TOKEN_VAULT_DERIVED_KEYS` | Optional, `false` by default. `true` seals tokens, sessions, and workflow secrets under separate keys derived from `TOKEN_VAULT_KEY`, as the broker on Cloudflare needs, and seals those already stored again when a bot host starts. Set it only once every bot host runs a version that reads them. |
| `DISCORD_TOKEN` | Stdio only. Ignored by the HTTP relay. |
| `DISCORD_MCP_TIER` | `all` runs both tiers in one process; `central` or `bot-host` runs one. See [Tiers](#tiers). |
| `BOT_HOSTS` | Split tiers only. Comma-separated base URL of every bot host. |
| `BOT_HOST_URL` | Bot hosts only. This host's URL, exactly as `BOT_HOSTS` lists it. |
| `BOT_HOST_SECRET` | Split tiers only. Shared random secret, at least 32 characters, that bot hosts require from central. |

`/health/live` and `/health/ready` return HTTP 200 when the process is serving.
They do not check Discord. `/mcp` returns 401 for missing, invalid, expired, or
revoked OAuth credentials. An unlisted human receives 403 `access_denied`;
invalid bot credentials receive 403 `invalid_bot_token`. Neither triggers another login.
Discord authentication rate limits return 429.

OAuth discovery lives at `/.well-known/oauth-protected-resource/mcp` and
`/.well-known/oauth-authorization-server`. The issuer supports dynamic public-client
registration at `/register`, authorization at `/authorize`, and code and refresh
exchange at `/token`. Both OAuth legs require S256 PKCE. The issuer validates exact redirects,
resource, issuer, browser state, and one-time codes. Registrations expire after
30 days. Client ID metadata documents are not implemented.

The same OAuth server also runs alone as a Cloudflare Worker, the auth server in
[apps/auth](./apps/auth), so sign-in and the waitlist work without central. Deploy it, and the
site that signs in through it, by
[the operating steps](./apps/docs/content/operating.md#the-auth-server-and-the-site-on-cloudflare).

### Bot hosting

Bot hosting keeps agents' bots online. An agent's first call for a bot stores its token,
encrypted, in the storage Worker and connects the bot to Discord's Gateway with an online
presence. Each later call restarts a 24-hour timer; when it runs out, the bot disconnects and
shows offline, unless it has enabled [workflows](#scripts-and-workflows) or someone who manages it
chose Keep online on the dashboard. Let go offline there disconnects a bot without enabled workflows
at once, until an agent next calls it. Startup brings every bot with enabled workflows online. The
dashboard says a bot is Online only while every one of its shards is ready, as of each bot host's
last check-in with storage, every five seconds.

A bot runs as many shards as Discord recommends. Shards identify as fast as Discord's
`max_concurrency` allows, and spend at most half the Identifies Discord says the bot has left
today, leaving the rest for the bot's other clients. When Discord says the bot needs more
shards, its shards reconnect with Discord's new count by themselves, and the events in between are
missed.

A restart keeps bots online. Each shard's Gateway session is stored encrypted alongside the
bot's token, and the next process resumes it, so Discord replays the events sent while the
server was down. Resuming needs only storage, not Discord's REST API. If Discord no
longer accepts a session, that shard connects afresh. A resumed bot keeps its shard count and
its 24-hour timer.

Set `STORAGE_URL` and `STORAGE_SECRET` for the
[storage Worker](./apps/docs/content/operating.md#bot-host-storage-on-cloudflare), `TOKEN_VAULT_KEY`
(generate it like `OAUTH_ENCRYPTION_KEY`), and a `DISCORD_OAUTH_ALLOWED_USER_IDS` list.
Without that list, the server logs a warning and serves the plain relay. The vault key stays on
bot hosts, so storage holds only ciphertext; back it up apart from storage: without it, stored
tokens cannot be decrypted.
Set `BUNDLER_URL` and `BUNDLER_SECRET` for the
[bundling Worker](./apps/docs/content/operating.md#the-bundling-worker-on-cloudflare), which
installs and bundles each published workflow's dependencies. Without them, bot hosts bundle
workflows themselves and need HTTPS access to `registry.npmjs.org`.

#### Voice

With bot hosting on, an agent can play audio in a voice channel, as music bots do, and hear
each person speaking, over one WebSocket in Opus or PCM16. Sending needs no notice to the
channel; receiving always posts one first, whose buttons let anyone opt out. Read
[Voice](./apps/docs/content/voice.md) for the socket protocol, the notice, and close codes.

### Tiers

The relay runs as one process by default. To scale, split it into two tiers, each with
as many replicas as it needs:

- **Central** serves MCP, OAuth, and workflow routes. It checks the login and the allowlist,
  reads the bot ID from the first segment of the bot token, and forwards the request to the
  bot host that owns that bot. It relays each [voice socket](#voice) to that bot host the same
  way. A workflow route names its bot in its path and is forwarded without a login. Central
  holds no bot tokens and calls Discord only to check logins. With `STORAGE_URL` and
  `STORAGE_SECRET`, central also records each agent call in storage, which keeps its bot
  online: bot hosts follow storage, so a bot comes online whether or not its owner answers.
- **Bot hosts** check each bot token with Discord and run its requests. All requests for one
  bot share one rate limiter, whichever central replica received them. `STORAGE_URL`,
  `STORAGE_SECRET` and `TOKEN_VAULT_KEY` go on bot hosts, and scripts and workflows run there, sharing the bot's
  rate limiter. A bot host starts bot hosting and offers `discord_script_run` and the workflow
  tools by the same `DISCORD_OAUTH_ALLOWED_USER_IDS` rules as the single process. Central
  enforces that allowlist and tells the bot host which human made each request, for the
  workflow change log.

Give both tiers the same `BOT_HOSTS` and `BOT_HOST_SECRET`. A bot's REST traffic belongs to
one bot host, chosen by rendezvous hashing over `BOT_HOSTS`, so every replica agrees on it, and
adding or removing a host moves only the bots that host gains or loses. A host answers 503 with
`Retry-After: 1` for a bot its list says it does not own, so a central still on an old list
costs a retry. A host also holds each bot it serves under a lease in storage, so while hosts
disagree on the list, a bot's new owner answers 503 until its old owner restarts. Change
`BOT_HOSTS` with a rolling restart; centrals can update in any order.

A bot's shards spread across the bot hosts that are running, each shard on one host at a time.
Each host renews its leases in storage every five seconds. When a host is told to stop, it takes no
new events, finishes those it accepted, for at most eight seconds, and then the others resume its
shards within five. When one dies, they do within about 20, once its leases expire.
Discord replays the events sent in between, but not those a host accepted, so one that dies loses
the few it hadn't run yet. The host that runs a bot's workflows remembers each
event for two minutes, so one that arrives again runs once, unless that host itself died in
between. A host that cannot reach storage stops its shards
before its leases expire, so another host never runs them at the same time. Each take of a lease
is its own hold, and storage keeps a session write only while the hold it was made under has the
lease, so a late write from a host, or from an earlier hold on the same host, never replaces the
session of whoever holds the shard now. Bot hosts compare
lease times across machines, so keep their clocks in sync, as NTP does. Each host spends only
its share of a bot's daily Identifies, and Identifies keep to Discord's `max_concurrency`
across hosts. A bot's workflows, schedules, routes, and voice run on the host that holds its REST
traffic: other hosts send it the events their shards receive, in order, for up to a minute each,
and a server's shard moves to it while the bot joins or plays in that server's voice channel.

Keep bot hosts off the public network: the hop from central is plain HTTP and carries bot
tokens.

Logins, refreshes, and MCP requests all work on any central replica, so no sticky routing is
needed.

For agent-operated clients, use the [curl example](./apps/docs/content/operating.md#curl).
For a developer-Team-derived access list, follow
[the explicit membership sync procedure](./apps/docs/content/operating.md#developer-team-allowlist).

Public routing lives in `mia-cx/yggdrasil-spec`. Consult
[DIRECTION.md](./DIRECTION.md) for the live deployment and migration state.

## Development

```sh
corepack pnpm check        # Formatting, TypeScript build, and ordinary tests
corepack pnpm spec:check   # Catalog coverage, classification, permissions, and determinism
corepack pnpm cli:verify   # The textile command, installed from its npm tarball
```

After changing the storage Worker's D1 tables, add a migration to `packages/storage/migrations/`
and commit it.

Integration tests cover browser/CLI login, credential bindings, code and refresh replay,
concurrent bridge refreshes,
OAuth revocation and expiry, concurrent bot isolation, reads, writes, rate limits, and
routing across central and bot-host processes.

## Earlier implementation

The repository began on 25 July 2026. MCP removed protocol sessions and the
initialization handshake in its [28 July 2026 revision](https://modelcontextprotocol.io/specification/2026-07-28/changelog).
Stateless HTTP was already possible before that revision.

[PLAN.md](./PLAN.md) describes the earlier stateful control-plane design.
Its libraries and tests remain in the workspace, but the server executable no
longer starts that application. Persistent templates/blueprints and PAT/OIDC
administration are outside the relay. Its Docker sandbox supervisor has been
removed; [workflows](#scripts-and-workflows) now run in workerd.

## License

Copyright © 2026 Mia and the Textile contributors.
Licensed under the [Mozilla Public License 2.0](./LICENSE).
Third-party code and specifications retain their original licenses.
