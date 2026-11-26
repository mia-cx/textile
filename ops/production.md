This is the internal runbook for textile.cx; it lives outside `apps/docs/content/`, so the docs site never publishes it.

# Textile production

The generic setup, with what each setting means, is
[the operating guide](../apps/docs/content/operating.md#the-auth-server-and-the-site-on-cloudflare). This file holds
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
The site also owns `www.textile.cx` as a custom domain; its Worker returns a 301 to `textile.cx`,
keeping the path and query without a dashboard redirect rule.

## First deploy

These steps set up production once. Run them from the repository root.

1. Check `env.production.vars` in `apps/auth/wrangler.jsonc` against the table above.
2. In the Discord Developer Portal, add `https://textile.cx/auth/discord/callback` to the
   application's OAuth2 redirects. Set up its bot in the Textile server as
   [the operating guide](../apps/docs/content/operating.md#community-server-and-waitlist) describes.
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
   - Zone `textile.cx`: Zone, Read. Wrangler lists zones to find the auth server routes'
     `zone_name`, so without it the deploy fails after the migrations have applied.
2. Save it in this repository as the Actions secret `CLOUDFLARE_API_TOKEN`
   (Settings, Secrets and variables, Actions).
3. In Settings, Actions, General, Workflow permissions, check that "Allow GitHub Actions to create
   and approve pull requests" is on. The Release workflow opens the release pull request with
   `GITHUB_TOKEN`, which can't do that while this is off.
4. Create a fine-grained GitHub token for staging. Set the resource owner to `mia-cx`, select only
   `mia-cx/yggdrasil-spec`, and give it Contents and Pull requests, both Read and write. Save it
   here as the Actions secret `YGG_STAGING_TOKEN`. The staging pull requests it opens show your
   name. Until it exists, CI warns and staging keeps its pins.
5. Keep `main` as the default branch, and merge into it only through pull requests. Branch
   protection needs GitHub Pro while the repository is private, so nothing enforces this yet.

### Day to day

1. In a pull request into `main`, run `pnpm changeset` for each app the change ships
   ([`.changeset/README.md`](../.changeset/README.md)).
2. Merge it. CI publishes `ghcr.io/mia-cx/textile/server` and `ghcr.io/mia-cx/textile/web`
   tagged `sha-<commit>`, then moves staging's digest pins on the `textile-staging` pull request
   in `mia-cx/yggdrasil-spec`. Merge that pull request, and ArgoCD rolls staging on olympus. The
   pins always move to the images of `main`'s newest commit, so re-running an older CI run never
   moves staging back.
3. The Release workflow opens or updates `chore(release): version apps`, which bumps each app's
   version and writes its `CHANGELOG.md`. Only a run on `main`'s newest commit touches it. A
   re-run of an older Release run starts a fresh run on `main` instead.
4. To release, open that pull request and select Approve workflows to run on its pending CI run,
   then merge it after CI passes. GitHub holds CI for approval because Actions itself pushed the
   pull request.
5. The merge deploys. The deploy checks the code unless CI already passed that exact tree on the
   release pull request. Then it applies the `textile-waitlist` migrations, deploys the auth
   server, and deploys the site. Each app version the release bumped gets a `<app>-v<version>`
   tag on its merge commit, such as `auth-v0.2.0`.

Releases deploy one at a time, checks included. Each deploy ships the newest release merge on
`main` at the moment it starts, so a run that started for an older release deploys the newer one.
The run's summary names the commit it deployed. Tagging then covers every release up to that
commit, including the ones a newer release deployed for.

If an automatic deploy fails, re-run its failed jobs from the run's page. The re-run resolves the
newest release again, so it deploys whatever is newest by then, and checks it unless the release
pull request already passed that exact tree.

To deploy one specific release, run the Release workflow by hand with `retry_release_commit` set
to its full merge commit SHA. A retry deploys that commit as it is, so retrying an older release
rolls production back to it. A retry is the only way to deploy a release older than the newest
one. Re-running a failed retry deploys the same pinned commit again, even if a newer release has
gone live since. That is what a rollback wants, so re-run a retry only while you still want that
commit live.

The server image has no production deploy yet. Its `server-v<version>` tag names the release
commit, whose image is `sha-<commit>`. The tag job tags the Workers first, then waits for CI to
publish each server image. A missing image fails only the server tag. CI builds every commit on
`main` in its own run, so if one failed, re-run that commit's CI run, then re-run the tag job. Bot
hosts on GKE will deploy from `deploy.yml` after the Workers.

## Staging and the old relay on olympus

Public routing and Athena's forwarding units live in `mia-cx/yggdrasil-spec`.
The public IngressRoute targets the native `discord-mcp-relay` Service.
Read `DIRECTION.md` before changing deployment targets. The old Athena PAT/OIDC
stack and its data remain intact but receive no public traffic. Preserve that
data independently; restoring its route needs an explicit recovery decision.
