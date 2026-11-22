---
title: Operating the relay
description: Run your own relay from source or containers, call it with curl, recover from failures, and keep its access list.
order: 5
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

Set `DISCORD_BOT_TOKEN` privately in your environment. This example supplies
headers through curl's stdin, keeping credentials out of its argument list:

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

Disable shell tracing when handling credentials. Do not print the credential
file, record headers in logs, or put tokens in URLs. Signed JWT claims are readable;
the relay uses encrypted JWTs for OAuth grants and never embeds a bot token.

## Failures and recovery

- HTTP 401 means login is missing, invalid, expired, or revoked. Run the helper with `--replace`.
- HTTP 403 `access_denied` means the human is not on this relay's allowlist. Ask the operator to update it.
- HTTP 403 `invalid_bot_token` means fix `X-Discord-Bot-Token`; another login will not fix it.
- HTTP 429 means Discord rate-limited validation. Honor `Retry-After`.
- HTTP 502 means Discord validation or request processing is unavailable.

Discord permission failures appear in MCP tool results. Use
`discord_permissions_explain` to inspect the bot's effective permissions.
OAuth identity does not prove bot ownership. Bot-token possession grants authority.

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

## Community server and waitlist

The relay can add everyone who signs in to a Discord server and give them a Waitlist role.
The role's members are the waitlist. Granting access still goes through the allowlist above.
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
each role to someone already in the server. It does this for everyone, before the allowlist check. The join gets
five seconds, rate-limit waits included. A failed or unfinished join never blocks a listed
person's sign-in. The relay logs the failure, with the person's Discord
user ID and Discord's error, but no credentials. A person the allowlist doesn't name goes back
to their client with `error=access_denied`, plus `waitlist=joined` when the join worked.

## The auth server and the site on Cloudflare

On `textile.cx`, sign-in runs without central: the auth server (`apps/auth`) is a Cloudflare
Worker serving the OAuth routes above, the allowlist, and the waitlist join, from the same code
central uses (`packages/login`). Its routes take `/register`, `/authorize`, `/token`,
`/auth/discord/callback`, and `/.well-known/oauth-authorization-server` on `textile.cx`; the
site (`apps/web`) owns every other path, and reaches `/register` and `/token` through a service
binding. `textile.cx` must be a zone in the Cloudflare account. Deploy from the repository root:

1. Check `env.production.vars` in `apps/auth/wrangler.jsonc`: `DISCORD_OAUTH_CLIENT_ID`,
   `DISCORD_COMMUNITY_GUILD_ID`, `DISCORD_COMMUNITY_WAITLIST_ROLE_ID`, and
   `DISCORD_COMMUNITY_DEFAULT_ROLE_IDS` name the Textile application, the Textile server, its
   waitlist role, and its divider roles.
2. In the Discord Developer Portal, add `https://textile.cx/auth/discord/callback` to that
   application's OAuth2 redirects, and set up its bot in the server as
   [above](#community-server-and-waitlist).
3. Build: `corepack pnpm install --frozen-lockfile && corepack pnpm build && corepack pnpm site:build`.
4. Create the waitlist database, which saves everyone who signs in with the email Discord gives:
   ```sh
   cd apps/auth
   pnpm exec wrangler d1 create textile-waitlist
   ```
   Put the `database_id` it prints in `env.production.d1_databases` in `wrangler.jsonc`, in place
   of the placeholder, then set up its table:
   ```sh
   pnpm exec wrangler d1 migrations apply textile-waitlist --remote --env production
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
8. Open `https://textile.cx/login` and sign in.

These steps set up production once. After that, every release applies new migrations in
`apps/auth/migrations/` and deploys both Workers; see [Releasing](#releasing).

`DISCORD_OAUTH_ALLOWED_USER_IDS` is a comma-separated list of Discord user IDs. An empty list
lets nobody in, and `*` is refused. Change it with `wrangler secret put` again, which deploys
it at once.

Two keys sign people out, each from a different place. Rotating the auth server's
`OAUTH_ENCRYPTION_KEY` voids every relay credential, so MCP clients must sign in again. The
website keeps its own sessions, sealed with its `SESSION_KEY`, and doesn't check them against the
auth server, so signing everyone out of the site takes rotating `SESSION_KEY` too.

Public routing and Athena's forwarding units live in `mia-cx/yggdrasil-spec`.
The public IngressRoute targets the native `discord-mcp-relay` Service.
Read `DIRECTION.md` before changing deployment targets. The old Athena PAT/OIDC
stack and its data remain intact but receive no public traffic. Preserve that
data independently; restoring its route needs an explicit recovery decision.

## Releasing

`main` is staging. Production ships when you merge the release pull request that Changesets keeps
open on `main`. The workflows are `.github/workflows/ci.yml` (images and staging),
`release.yml` (the release pull request and tags), and `deploy.yml` (production).

### One-time setup

1. Create a Cloudflare API token in the dashboard under My Profile, API Tokens. Give it these
   permissions:
   - Account `492214885e7a580ccc1d141dfdb4dc5f`: Workers Scripts, Edit.
   - Account `492214885e7a580ccc1d141dfdb4dc5f`: D1, Edit.
   - Zone `textile.cx`: Workers Routes, Edit.
2. Save it in this repository as the Actions secret `CLOUDFLARE_API_TOKEN`
   (Settings, Secrets and variables, Actions).
3. Create a fine-grained GitHub token for staging. Set the resource owner to `mia-cx`, select only
   `mia-cx/yggdrasil-spec`, and give it Contents and Pull requests, both Read and write. Save it
   here as the Actions secret `YGG_STAGING_TOKEN`. The staging pull requests it opens show your
   name. Until it exists, CI warns and staging keeps its pins.
4. Keep `main` as the default branch, and merge into it only through pull requests. Branch
   protection needs GitHub Pro while the repository is private, so nothing enforces this yet.

### Day to day

1. In a pull request into `main`, run `pnpm changeset` for each app the change ships
   ([`.changeset/README.md`](https://github.com/mia-cx/textile/blob/main/.changeset/README.md)).
2. Merge it. CI publishes `ghcr.io/mia-cx/textile/server` and `ghcr.io/mia-cx/textile/web`
   tagged `sha-<commit>`, then moves staging's digest pins on the `textile-staging` pull request
   in `mia-cx/yggdrasil-spec`. Merge that pull request, and ArgoCD rolls staging on olympus.
3. The Release workflow opens or updates `chore(release): version apps`, which bumps each app's
   version and writes its `CHANGELOG.md`.
4. To release, close and reopen that pull request once, so CI runs on it, then merge it after
   CI passes. GitHub runs no workflows on a pull request that Actions itself pushed.
5. The merge deploys its exact commit. The deploy checks the code unless CI already passed that
   exact tree on the release pull request. Then it applies the `textile-waitlist` migrations,
   deploys the auth server, and deploys the site. Each released app gets a `<app>-v<version>` tag
   on the commit, such as `auth-v0.2.0`.

If a deploy fails, re-run its failed jobs from the run's page. Or run the Release workflow by hand
with `retry_release_commit` set to the full merge commit SHA. A retry deploys that commit as it is,
so retrying an older release rolls production back to it.

The server image has no production deploy yet. Its `server-v<version>` tag names the release
commit, whose image is `sha-<commit>`. Bot hosts on GKE will deploy from `deploy.yml` after the
Workers.
