This is the internal runbook for textile.cx; it lives outside `docs/`, so the docs site never publishes it.

# Textile production

The generic setup, with what each setting means, is
[docs/operating.md](../docs/operating.md#the-auth-server-and-the-site-on-cloudflare). This file holds
the values and steps for Textile's own deployment.

## Where it runs

| What | Value |
| --- | --- |
| Cloudflare account | `492214885e7a580ccc1d141dfdb4dc5f` |
| Cloudflare zone | `textile.cx` |
| Auth server Worker | `textile-auth-production` (`apps/auth`, `env.production`) |
| Site Worker | `textile-web-production` (`apps/web`, `env.production`) |
| Waitlist database | D1 `textile-waitlist`, ID `6e6f6d22-462b-42bf-aa32-6cef24e83d5f`, location `enam` |
| Discord application | `1162037890742759424` |
| Textile Discord server | `1354453764391702748` |
| Waitlist role | `1569097252096446476` |
| Default roles | `1573974013250764880`, `1573980050297065551`, `1573981503334121505`: the Levels, Notifications, and Pronouns dividers |

The Discord IDs are `env.production.vars` in `apps/auth/wrangler.jsonc`, and the database is its
`env.production.d1_databases`. The auth server takes its OAuth paths on `textile.cx` with routes.
The site owns every other path as a custom domain, and reaches the auth server through its `AUTH`
service binding to `textile-auth-production`.

## First deploy

These steps set up production once. Run them from the repository root.

1. Check `env.production.vars` in `apps/auth/wrangler.jsonc` against the table above.
2. In the Discord Developer Portal, add `https://textile.cx/auth/discord/callback` to the
   application's OAuth2 redirects. Set up its bot in the Textile server as
   [docs/operating.md](../docs/operating.md#community-server-and-waitlist) describes.
3. Build: `corepack pnpm install --frozen-lockfile && corepack pnpm build && corepack pnpm site:build`.
4. Create the waitlist database, which saves everyone who signs in with the email Discord gives:
   ```sh
   cd apps/auth
   pnpm exec wrangler d1 create textile-waitlist --location enam
   ```
   Put the `database_id` it prints in `env.production.d1_databases` in `wrangler.jsonc`, then set up
   its table:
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

After that, every release applies new migrations in `apps/auth/migrations/` and deploys both
Workers; see [Releasing](#releasing).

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
   ([`.changeset/README.md`](../.changeset/README.md)).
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

## Staging and the old relay on olympus

Public routing and Athena's forwarding units live in `mia-cx/yggdrasil-spec`.
The public IngressRoute targets the native `discord-mcp-relay` Service.
Read `DIRECTION.md` before changing deployment targets. The old Athena PAT/OIDC
stack and its data remain intact but receive no public traffic. Preserve that
data independently; restoring its route needs an explicit recovery decision.
