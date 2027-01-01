---
title: Operating the relay
description: Run your own relay from source or containers, call it with curl, recover from failures, and keep its access list.
order: 7
---

Configure one relay-owned Discord OAuth application as described in the
[README](https://github.com/mia-cx/textile#deploy).
HTTP fails closed if its OAuth settings are missing. Each caller logs in with
Discord and supplies a separate bot credential on every MCP request.

## Source and containers

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm start
```

For containers, fill `docker/.env.example` into a private `.env`, then run
`docker compose --env-file .env up -d` from `docker/`. Use one server process
and TLS termination. There is no database or state volume.

Local stdio uses `MCP_TRANSPORT=stdio DISCORD_TOKEN=...` and does not require OAuth.
Never expose a local stdio process as an unauthenticated network proxy.

## Curl

Run `node scripts/login.mjs https://YOUR_HOST/mcp` on the machine with your browser.
It saves the relay credential in `~/.config/discord-mcp/login.json`.
Agents can prepare the command; the human approves the Discord login.

This example supplies headers through curl's stdin, keeping credentials out of its argument list.
Set `DISCORD_BOT_TOKEN` privately in your environment first. Where central runs on Cloudflare and
you chose the bot at sign-in, leave the `X-Discord-Bot-Token` line out:

```sh
MCP_ACCESS_TOKEN="$(node -p 'JSON.parse(require("node:fs").readFileSync(require("node:path").join(require("node:os").homedir(), ".config/discord-mcp/login.json"), "utf8")).access_token')"
curl --silent --show-error --fail-with-body --config - <<EOF
url = "https://YOUR_HOST/mcp"
request = "POST"
header = "Authorization: Bearer $MCP_ACCESS_TOKEN"
header = "X-Discord-Bot-Token: $DISCORD_BOT_TOKEN"
header = "Content-Type: application/json"
header = "MCP-Method: tools/list"
header = "MCP-Protocol-Version: 2026-07-28"
data = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"tools/list\\",\\"params\\":{\\"_meta\\":{\\"io.modelcontextprotocol/protocolVersion\\":\\"2026-07-28\\",\\"io.modelcontextprotocol/clientCapabilities\\":{}}}}"
EOF
unset MCP_ACCESS_TOKEN
```

When Cloudflare Access guards the relay, set `TEXTILE_ACCESS_CLIENT_ID` and
`TEXTILE_ACCESS_CLIENT_SECRET` to an Access service token's Client ID and Client Secret. The login
helper and the stdio bridge (`scripts/client.mjs`) then send them as `CF-Access-Client-Id` and
`CF-Access-Client-Secret` on every request, the OAuth ones included. The bridge also reads both
from `access.env` beside `login.json`, one `NAME=value` per line, so agent configs that start it
need no credentials. With curl, add both headers
the same way as the others. The browser step of the login goes through Access's own sign-in.

Disable shell tracing when handling credentials. Do not print the credential
file, record headers in logs, or put tokens in URLs. Signed JWT claims are readable;
the relay uses encrypted JWTs for OAuth grants and never embeds a bot token.

## Failures and recovery

- HTTP 401 means login is missing, invalid, expired, or revoked. Run the helper with `--replace`.
- HTTP 403 `access_denied` means the human isn't on this relay's allowlist and didn't join by an
  [invite link](#invite-links), or was removed. Open an invite link and sign in there, or ask the operator.
- HTTP 403 `invalid_bot_token` means fix `X-Discord-Bot-Token`; another login will not fix it.
- Without that header, `no_bots` and `bot_not_granted` mean the login may not act as the bot: sign in
  again and choose it. `bot_required` means name one of its bots in `bot_id`. `not_bot_manager` means
  Discord doesn't name the human as managing the bot. A tool call gets these as its result, in words;
  the voice and agent sockets answer with HTTP 400 or 403.
- HTTP 429 with `discord_rate_limited` means Discord rate-limited validation, or the human sent more
  than 30 bot tokens in a minute that Discord hadn't accepted before. Honor `Retry-After`.
- HTTP 429 with `too_many_requests` means one caller made more than 60 sign-in requests in a minute,
  counting an IPv6 caller by its /64. Honor `Retry-After`.
- HTTP 400 from `/register` or `/authorize` can mean the client's redirect is on the relay's own
  host, a host below it, or the Activity host. Only the site's own callback may be.
- HTTP 502 means Discord validation or request processing is unavailable.

Discord permission failures appear in MCP tool results. Use
`discord_permissions_explain` to inspect the bot's effective permissions.
OAuth identity does not prove bot ownership. Possession of the token in `X-Discord-Bot-Token` grants
authority.

No bot credential, authentication result, or Discord response is cached.
A reset bot token or revoked Discord login stops working on its next request.
Preserve the relay's OAuth client settings and encryption key outside the container.
Changing the key invalidates all issued credentials. A server restart keeps both completed
logins and logins in progress.

## Developer-Team allowlist

Set `DISCORD_OAUTH_ALLOWED_USER_IDS` to a comma-separated list of Discord user IDs.
The relay checks it after validating the human's Discord grant on every request,
including credentials issued before the restriction. Unlisted accounts cannot
complete new logins. An unset value or `*` allows any human; an empty value denies everyone.
Malformed IDs stop startup rather than silently disabling the restriction.

To derive the list from the relay application's developer Team:

1. Read `GET /applications/@me` using that application's bot token on a trusted
   operator machine. Confirm the returned application ID matches `DISCORD_OAUTH_CLIENT_ID`.
2. Take `team.members[].user.id` only where `membership_state` is `2` (accepted),
   with `team_id` matching that Team. Pending invitations do not grant access.
3. Save those IDs privately as `DISCORD_OAUTH_ALLOWED_USER_IDS`, then restart the
   relay. For Kubernetes, store the value in a Secret referenced by the Deployment.

This is an explicit membership snapshot, not an automatic Discord Team sync.
Repeat all three steps after adding or removing Team members. An empty Team or
failed lookup must not turn into `*` or an unset restriction. Keep the existing
restriction until a complete replacement is verified.

Operators can also approve additional Discord accounts directly. Preserve those
explicit additions when resyncing Team membership; Team membership is not a
requirement for an account the operator has separately approved. Keep the full
access list private rather than publishing user IDs in deployment manifests.

The Team lookup does not require keeping its bot token on the relay. Team
membership details and this restriction remain operator-side, outside Git.
See Discord's [application](https://docs.discord.com/developers/resources/application#get-current-application)
and [Team](https://docs.discord.com/developers/topics/teams#data-models) documentation.

## Invite links

Where central runs [on Cloudflare](#the-auth-server-and-the-site-on-cloudflare) with the
[storage Worker](#bot-host-storage-on-cloudflare), people can also join by opening
`https://<your domain>/invite/<code>` and signing in with Discord. They are kept in storage, beside
the list above, and either one gives access. A central that isn't a Worker, or runs without storage,
has only the list.

Everyone with access has a link of their own for 5 people, on the dashboard under Invites. It stops
working when they replace it or lose access. As the operator, you make links with a name, a limit, and
an optional last day (UTC), from a checkout with Node 24.9 or later:

```sh
export STORAGE_URL=https://<your storage hostname> SITE_URL=https://<your domain>
export STORAGE_SECRET=<your storage secret>
node packages/storage/scripts/invites.ts make "launch post" 50 2027-01-31
node packages/storage/scripts/invites.ts
node packages/storage/scripts/invites.ts stop "launch post"
node packages/storage/scripts/invites.ts remove <Discord user ID>
node packages/storage/scripts/invites.ts restore <Discord user ID>
```

Without a command, it lists your links and everyone who joined. Set `STORAGE_ACCESS_CLIENT_ID` and
`STORAGE_ACCESS_CLIENT_SECRET` too where Cloudflare Access guards storage. Someone removed is refused
on their next request, and no invite lets them back in until you restore them; the list above does.
Remove people you take off that list here too, or an invite can bring them back. While storage can't
be read, people on the list still get in, and everyone else is asked to try again.

## Community server and waitlist

The relay can add everyone who signs in to a Discord server and give them a Waitlist role.
The role's members are the waitlist. The role grants no access: the allowlist and invite links above do.
Set all three settings to turn this on. Partial settings or malformed IDs stop startup.

| Setting | Value |
| --- | --- |
| `DISCORD_COMMUNITY_GUILD_ID` | The server's ID. |
| `DISCORD_COMMUNITY_BOT_TOKEN` | The bot token of the relay's own Discord application. Keep it in a Secret. |
| `DISCORD_COMMUNITY_WAITLIST_ROLE_ID` | The Waitlist role's ID. |
| `DISCORD_COMMUNITY_DEFAULT_ROLE_IDS` | Optional. Comma-separated IDs of roles everyone also gets when they join, such as the server's divider roles. It needs the three settings above. |

Discord adds a person to a server only through the bot of the application they signed in to,
so the bot must belong to the application named by `DISCORD_OAUTH_CLIENT_ID`. Set it up once:

1. Add the application's bot to the server with the Create Instant Invite and Manage Roles
   permissions.
2. In the server's role list, drag the bot's role above the Waitlist role and the default roles.

With the settings on, login asks Discord for `identify` and `guilds.join`. After Discord's
callback, the relay adds the person with the Waitlist role and the default roles, or gives
each role to someone already in the server. It does this for everyone, before it checks their access.
The join gets five seconds, rate-limit waits included. A failed or unfinished join never blocks the
sign-in of someone with access. The relay logs the failure, with the person's Discord
user ID and Discord's error, but no credentials. A person without access goes back
to their client with `error=access_denied`, plus `waitlist=joined` when the join worked.

## The auth server and the site on Cloudflare

Sign-in can run without central: the auth server (`apps/auth`) is a Cloudflare Worker serving
the OAuth routes above, the allowlist, and the waitlist join, from the same code central uses
(`packages/login`). Its routes take `/register`, `/authorize`, `/token`,
`/auth/discord/callback`, and `/.well-known/oauth-authorization-server` on your domain. The site
(`apps/web`) owns every other path, and reaches `/register` and `/token` through a service
binding. Your domain must be a zone in your Cloudflare account.

Both Workers deploy as their `env.production`, so wrangler names them `<name>-production`, where
`<name>` is the top-level `name` in each `wrangler.jsonc`. As committed, `env.production` in
`apps/auth/wrangler.jsonc` is central too. To run sign-in alone, delete its `services`,
`durable_objects`, `TOOLS_ON_WORKER`, `ACTIVITY_HOST`, and `BOT_HOSTS`, and from `secrets.required`
everything but the four secrets step 5 puts. Keep its `ratelimits`, which bound each caller's sign-in
requests; the `namespace_id` can be any integer no other rate limit in your account uses. In
`apps/web/wrangler.jsonc`, delete `DASHBOARD`. Then set these in the two files:

| File | Field | Value |
| --- | --- | --- |
| `apps/auth/wrangler.jsonc` | `env.production.routes` | Only the five paths above, on `<your domain>`, with `zone_name` set to it. |
| `apps/auth/wrangler.jsonc` | `env.production.vars.PUBLIC_BASE_URL` | `https://<your domain>`. |
| `apps/auth/wrangler.jsonc` | `env.production.vars.DISCORD_OAUTH_CLIENT_ID` | `<your Discord application ID>`. |
| `apps/auth/wrangler.jsonc` | `env.production.vars.DISCORD_COMMUNITY_*` | `<your Discord server ID>`, `<your Waitlist role ID>`, and `<your default role IDs>`, as [above](#community-server-and-waitlist). |
| `apps/auth/wrangler.jsonc` | `env.production.d1_databases` | `<your waitlist database name>` and the ID step 4 prints. |
| `apps/web/wrangler.jsonc` | `env.production.routes` | `<your domain>` as a custom domain. |
| `apps/web/wrangler.jsonc` | `env.production.vars.AUTH_URL` | `https://<your domain>`. |
| `apps/web/wrangler.jsonc` | `env.production.services` | The `AUTH` binding to `<your auth Worker name>`. |

Then deploy from the repository root:

1. In the Discord Developer Portal, add `https://<your domain>/auth/discord/callback` to your
   application's OAuth2 redirects, and set up its bot in your server as
   [above](#community-server-and-waitlist).
2. Build: `corepack pnpm install --frozen-lockfile && corepack pnpm build`.
3. Build the site, with the docs under `/docs`: `corepack pnpm site:build`.
4. Create the waitlist database, which saves everyone who signs in with the email Discord gives:
   ```sh
   cd apps/auth
   pnpm exec wrangler d1 create <your waitlist database name>
   ```
   Put the `database_id` it prints in `env.production.d1_databases` in `wrangler.jsonc`, then set
   up its table:
   ```sh
   pnpm exec wrangler d1 migrations apply <your waitlist database name> --remote --env production
   ```
5. Put the auth server's secrets, still in `apps/auth`. Each command prompts for the value; the
   first offers to create the Worker.
   ```sh
   openssl rand -base64 32 | pnpm exec wrangler secret put OAUTH_ENCRYPTION_KEY --env production
   pnpm exec wrangler secret put DISCORD_OAUTH_CLIENT_SECRET --env production
   pnpm exec wrangler secret put DISCORD_OAUTH_ALLOWED_USER_IDS --env production
   pnpm exec wrangler secret put DISCORD_COMMUNITY_BOT_TOKEN --env production
   ```
6. Deploy the auth server, still in `apps/auth`: `pnpm exec wrangler deploy --env production`.
7. Put the site's secret and deploy it, which needs the auth server live for its service binding:
   ```sh
   cd ../web
   openssl rand -base64 32 | pnpm exec wrangler secret put SESSION_KEY --env production
   pnpm exec wrangler deploy --env production
   ```
8. Open `https://<your domain>/login` and sign in.

To update a deployment, apply any new migrations in `apps/auth/migrations/` with the same
`migrations apply` command, then deploy the auth server and the site again, in that order.

`DISCORD_OAUTH_ALLOWED_USER_IDS` is a comma-separated list of Discord user IDs. An empty list
lets nobody in, and `*` is refused. Change it with `wrangler secret put` again, which deploys
it at once. Someone taken off it is refused on their next request. Where this Worker is central
too, it writes the list to storage each minute, so the sockets they have open end as well: a
connected agent's at the first message after that, and a voice socket within another minute. Bot
hosts need no restart for it. If the list can't be written or read, open sockets stay open until
it can.

The site can also sign people in through a central that isn't a Worker in its zone, such as one
self-hosted: set its `AUTH_URL` to central's origin and leave out the `AUTH` binding, so `/register`
and `/token` go out over the internet. Central on Cloudflare, sharing the site's hostname, needs
the binding instead, as [below](#bot-hosts-on-gke-central-on-cloudflare). When Cloudflare Access guards that hostname, give the site an
Access service token with `wrangler secret put ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET`; it sends
them on both requests.

Two keys sign people out, each from a different place. Rotating the auth server's
`OAUTH_ENCRYPTION_KEY` voids every relay credential, so MCP clients must sign in again. The
website keeps its own sessions, sealed with its `SESSION_KEY`, and doesn't check them against the
auth server, so signing everyone out of the site takes rotating `SESSION_KEY` too.

## Bot-host storage on Cloudflare

Bot hosts keep everything they store in the storage Worker (`packages/storage`): leases and each
shard's Gateway session in one Durable Object, which runs every claim and fenced write alone, and
bots, workflows, workflow state, runs, and voice opt-outs in D1. Both are pinned to eastern North
America, next to the bot hosts in `us-east1`. Bot hosts and central call it at `STORAGE_URL` with
`Authorization: Bearer $STORAGE_SECRET`. Central records each agent call there, and every change
to which bots are online, and with what intents and presence, reaches every bot host over a
WebSocket from the Durable Object, beside voice opt-out changes. Tokens and sessions arrive sealed
with `TOKEN_VAULT_KEY`, which only bot hosts hold; the token central passes along with a call is
sealed under a key derived from `BOT_HOST_SECRET`. Set it up from `packages/storage`:

1. Create the database in eastern North America:

   ```sh
   pnpm exec wrangler d1 create textile-storage --location enam
   ```

   Put the `database_id` it prints in `env.production.d1_databases` in `wrangler.jsonc`.
2. Apply the migrations: `pnpm exec wrangler d1 migrations apply textile-storage --remote --env production`.
3. Generate the secret once and keep it in your deployment's secret store. Put it in the Worker,
   and give bot hosts the same value as `STORAGE_SECRET`:

   ```sh
   STORAGE_SECRET=$(openssl rand -base64 32)
   printf %s "$STORAGE_SECRET" | pnpm exec wrangler secret put STORAGE_SECRET --env production
   ```

4. Set `env.production.routes` in `wrangler.jsonc` to the storage hostname on your domain, and
   deploy: `pnpm exec wrangler deploy --env production`. Bot hosts and central then take
   `STORAGE_URL=https://<that hostname>`.

A later migration in `migrations/` goes out with `wrangler d1 migrations apply` before the deploy
that needs it.

To keep the storage Worker off the open internet, put a Cloudflare Access application on its
hostname that admits only a service token. Give bot hosts and central the token's Client ID and
Client Secret as `STORAGE_ACCESS_CLIENT_ID` and `STORAGE_ACCESS_CLIENT_SECRET`, and they send them
as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers on every request, the feed's
WebSocket included. A request then needs both that token and `STORAGE_SECRET`.

The same Worker also runs in wrangler's local runtime from `docker/storage.Dockerfile`
(published by CI as `ghcr.io/mia-cx/textile/storage`), beside its bot hosts, with its D1 and Durable Object on a persistent volume at `/data` and
`STORAGE_SECRET` from the environment. It applies pending migrations as it starts and listens on
port 8789; bot hosts take `STORAGE_URL=http://<its service>:8789`. Its storage starts empty:
bots come back online on their agents' next call. Voice opt-outs don't, so copy any from the
Postgres the bot hosts used before. Stop the Postgres-backed bot hosts first, so no opt-out lands after
the export, and check both tables' counts match the source before new bot hosts receive voice:

```sh
psql "$DATABASE_URL" -Atc "
  SELECT format('INSERT OR IGNORE INTO voice_global_opt_outs (user_id) VALUES (%L);', user_id)
  FROM voice_global_opt_outs UNION ALL
  SELECT format('INSERT OR IGNORE INTO voice_opt_outs (bot_id, guild_id, user_id) VALUES (%L, %L, %L);',
    bot_id, guild_id, user_id) FROM voice_opt_outs" > opt-outs.sql
docker cp opt-outs.sql <storage container>:/tmp/opt-outs.sql
docker exec <storage container> pnpm exec wrangler d1 execute textile-storage --local \
  --persist-to /data --file /tmp/opt-outs.sql
```

## The bundling Worker on Cloudflare

Bot hosts never bundle. Publishing a workflow sends its source, dependencies, and lockfile to the
bundling Worker (`apps/bundler`), which installs the packages from the npm registry, checks each
tarball against its integrity hash, and bundles them with esbuild-wasm. It applies the same rules,
from `packages/workflow-bundle`, that a bot host applies when it bundles itself, so publishing
answers the same bundle or the same validation errors either way. Bot hosts call it at
`BUNDLER_URL` with `Authorization: Bearer $BUNDLER_SECRET`; without `BUNDLER_URL`, they bundle
in-process, as in local development. Set it up from `apps/bundler`:

1. Generate the secret once and keep it in your deployment's secret store. Put it in the Worker,
   and give each of its callers the same value as `BUNDLER_SECRET`:

   ```sh
   BUNDLER_SECRET=$(openssl rand -base64 32)
   printf %s "$BUNDLER_SECRET" | pnpm exec wrangler secret put BUNDLER_SECRET --env production
   ```

2. As committed, `env.production` has no hostname, which is enough when central runs with
   `TOOLS_ON_WORKER` set to `all`: central and the dispatch Worker then call it through service
   bindings, and bot hosts never do. When bot hosts publish, add `env.production.routes` to
   `wrangler.jsonc` with a bundler hostname on your domain. Keep that hostname outside Cloudflare
   Access: bot hosts send it only `BUNDLER_SECRET`, not an Access service token. Build its shared
   package with `pnpm exec tsc --build`, and deploy:
   `pnpm exec wrangler deploy --env production`. With a hostname, bot hosts then take
   `BUNDLER_URL=https://<that hostname>`.

The Worker holds a workflow's packages in memory, so their tarballs and unpacked files together
are capped at 64 MB, it runs one build at a time, and its CPU limit is raised to two minutes for
large bundles. Registry redirects fail the install.

To move bot hosts onto it, put `BUNDLER_SECRET` in the Worker and in the bot hosts' secret store,
deploy the Worker, and only then set `BUNDLER_URL` on the bot hosts: a bot host with
`BUNDLER_URL` but no `BUNDLER_SECRET` fails to start. Imports built from a variable,
like `require('./locales/' + name)`, don't bundle on either path.

## Bot hosts on GKE, central on Cloudflare

The bot hosts can run on GKE Autopilot with everything else on Cloudflare: the storage Worker
[above](#bot-host-storage-on-cloudflare), the site, and central, which is the auth server's Worker
with `BOT_HOSTS` set (`apps/auth/README.md` lists its settings). Central reaches each bot host
through a Cloudflare Tunnel the cluster dials out, at a hostname of its own, so nothing on GKE takes
inbound traffic. One public hostname serves central and the site: central's Worker takes its paths,
and the site's Worker takes the rest. Cloudflare Access guards it. `deploy/staging/` in the
repository is a working kustomization of this setup, on top of `deploy/base/`; copy both and replace
its project, hostnames, and names with your own.

| Piece | What runs |
| --- | --- |
| `bot-host.yaml` | The bot hosts, a StatefulSet of two on separate nodes, with the headless Service `BOT_HOSTS` names. Only cloudflared and each other reach them. They call the storage Worker through its Access application. |
| `cloudflared.yaml` | `cloudflared`, running the remotely managed tunnel from its token. Nothing reaches it. |
| `secrets.yaml` | One `SecretProviderClass` per workload, for GKE's Secret Manager add-on. |
| `service-account.yaml` | The Kubernetes service account the pods run as, bound by Workload Identity to a Google service account that can read the secrets. |

Every secret is a Secret Manager secret, mounted as a file named after the environment variable it
feeds. The server's command exports each file in `/secrets` before it starts, and cloudflared
reads `TUNNEL_TOKEN` with `--token-file`. Bot hosts get `BOT_HOST_SECRET`,
`DISCORD_OAUTH_ALLOWED_USER_IDS`, `TOKEN_VAULT_KEY`, `STORAGE_SECRET`, and the storage Worker's
Access service token. Only bot hosts hold the vault key. Central's Worker holds its own secrets:
`BOT_HOST_SECRET`, the sign-in's, `STORAGE_SECRET`, and the service token for the bot hosts'
hostnames.

Set it up once:

1. Create the Secret Manager secrets, and grant the Google service account `roles/secretmanager.secretAccessor` on them.
2. Put an Access application on `<your domain>` that admits you by login and your MCP clients by
   service token, and bypasses `/workflows/*`, which bots' external services call. It goes first,
   so the hostname is never public without it.
3. Create a remotely managed tunnel, and apply the kustomization with its token in Secret Manager
   and the server image pinned by digest:

   ```sh
   cd deploy/staging
   kustomize edit set image ghcr.io/mia-cx/textile/server=ghcr.io/mia-cx/textile/server@sha256:<digest>
   kubectl apply -k .
   ```

4. Give the tunnel one public hostname per bot host, each with the service
   `http://<bot host pod>.<headless Service>.<namespace>.svc.cluster.local:3000`, and put an Access
   application on those hostnames that admits only central's service token.
5. Deploy central: the auth server's Worker with `BOT_HOSTS` mapping each bot host's name, exactly
   as the bot hosts' `BOT_HOSTS` lists it, to its tunnel hostname, a `STORAGE` service binding, and
   its secrets. Its `global_fetch_strictly_public` flag sends its requests to those hostnames in
   through Cloudflare's front door, so Access checks them; a Worker's fetch to its own zone would
   otherwise skip Access. Give it Worker routes on `<your domain>` for `/mcp`, `/voice*`, `/agents/*`,
   `/register`, `/authorize*`, `/token`, `/auth/discord/*`, `/.well-known/*`, `/workflows/*`, and `/health/*`.
   Route patterns match the query string too, so the paths that carry one end in `*`.
6. Deploy the site's Worker on `<your domain>/*` as a route, with `AUTH_URL` set to
   `https://<your domain>`, the `AUTH` binding to central's Worker, and the Access service token, as
   [above](#the-auth-server-and-the-site-on-cloudflare). The binding matters: a Worker's fetch to
   its own zone skips Worker routes and goes to the zone's origin, so without it the site's
   `/register` and `/token` calls would never reach central.

Check it: `https://<your domain>/health/ready` answers central's `{"ok":true}` with the service
token's headers and Access's sign-in without them, and `node scripts/login.mjs https://<your domain>/mcp`
signs in with `TEXTILE_ACCESS_CLIENT_ID` and `TEXTILE_ACCESS_CLIENT_SECRET` set.
