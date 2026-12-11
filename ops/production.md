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
4. Keep `main` as the default branch, and merge into it only through pull requests. Branch
   protection needs GitHub Pro while the repository is private, so nothing enforces this yet.

### Day to day

1. In a pull request into `main`, run `pnpm changeset` for each app the change ships
   ([`.changeset/README.md`](../.changeset/README.md)).
2. Merge it. CI publishes `ghcr.io/mia-cx/textile/server` and `ghcr.io/mia-cx/textile/web`
   tagged `sha-<commit>`, and deploys [staging](#staging): its two Workers to Cloudflare and its
   server image to GKE. Each staging deploy ships `main`'s newest commit, so re-running an older CI
   run never moves staging back.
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

## Staging

Staging runs `main` at `https://staging.textile.cx`, behind Cloudflare Access, as
[the operating guide](../apps/docs/content/operating.md#bot-hosts-on-gke-central-on-cloudflare)
describes.

| What | Value |
| --- | --- |
| GKE cluster | `textile`, Autopilot, project `textile-515510`, region `us-east1`, namespace `textile-staging` |
| Manifests | `deploy/staging/`: two bot hosts and cloudflared |
| Pod service account | `textile-bot-host`, as `textile-staging-bot-host@textile-515510.iam.gserviceaccount.com` |
| Secrets | Secret Manager, `projects/textile-515510/secrets/textile-staging-*` |
| Central | `textile-auth-staging` (`apps/auth`, `env.staging`), on routes for central's paths |
| Tunnel | `textile-staging`, remotely managed, to each bot host at its own hostname ([Central on Cloudflare](#central-on-cloudflare)) |
| Site Worker | `textile-web-staging` (`apps/web`, `env.staging`) on route `staging.textile.cx/*` |
| Storage Worker | `textile-storage-staging` (`packages/storage`, `env.staging`) at `https://staging-storage.textile.cx`, D1 `textile-storage-staging` |
| CI deployer | `textile-staging-deployer@textile-515510.iam.gserviceaccount.com`, through Workload Identity Federation provider `projects/248969293116/locations/global/workloadIdentityPools/github/providers/textile` |

Every push to `main` runs three deploys in `ci.yml`, each one at a time and each shipping `main`'s
newest commit: `staging-storage` applies the storage migrations and deploys that Worker,
`staging-web` builds and deploys the site, and `staging-gke` applies `deploy/staging` with the
commit's server image digest and waits for the rollouts. The deployer can only be assumed from
`ci.yml` on `main`, and edits only `textile-staging`.

Central's paths, `/mcp`, `/voice*`, `/register`, `/authorize*`, `/token`, `/auth/discord/*`,
`/.well-known/*`, `/workflows/*` and `/health/*`, have Worker routes to `textile-auth-staging`,
pointed there by hand. Route patterns match the query string too, so `/voice` and `/authorize`,
which carry one, end in `*`. Everything else goes to the site, which signs people in through central's OAuth on the
same hostname: its calls to `/register` and `/token` go to `textile-auth-staging` through its `AUTH`
service binding, since a fetch to its own zone would skip Worker routes. Access admits the owner
by login and MCP clients by service token, and bypasses `/workflows/*`.

The Secret Manager secrets. Bot hosts and cloudflared mount each as the file its variable is named
after; central's Worker holds copies as Worker secrets, put by hand
([Central on Cloudflare](#central-on-cloudflare)), so a new version reaches it only when put again:

| Secret | Variable | Read by |
| --- | --- | --- |
| `textile-staging-token-vault-key` | `TOKEN_VAULT_KEY` | bot hosts |
| `textile-staging-bot-host-secret` | `BOT_HOST_SECRET` | central, bot hosts |
| `textile-staging-allowed-user-ids` | `DISCORD_OAUTH_ALLOWED_USER_IDS` | central, bot hosts |
| `textile-staging-storage-secret` | `STORAGE_SECRET` | bot hosts |
| `textile-staging-storage-access-client-id` | `STORAGE_ACCESS_CLIENT_ID` | bot hosts |
| `textile-staging-storage-access-client-secret` | `STORAGE_ACCESS_CLIENT_SECRET` | bot hosts |
| `textile-staging-tunnel-token` | `TUNNEL_TOKEN` | cloudflared |
| `textile-staging-oauth-client-secret` | `DISCORD_OAUTH_CLIENT_SECRET` | central |
| `textile-staging-oauth-encryption-key` | `OAUTH_ENCRYPTION_KEY` | central |
| `textile-staging-community-bot-token` | `DISCORD_COMMUNITY_BOT_TOKEN` | central |
| `textile-staging-community-guild-id` | `DISCORD_COMMUNITY_GUILD_ID` | central |
| `textile-staging-community-waitlist-role-id` | `DISCORD_COMMUNITY_WAITLIST_ROLE_ID` | central |
| `textile-staging-central-access-client-id` | `BOT_HOST_ACCESS_CLIENT_ID` | central |
| `textile-staging-central-access-client-secret` | `BOT_HOST_ACCESS_CLIENT_SECRET` | central |

A secret's new version reaches a pod when it restarts:
`kubectl -n textile-staging rollout restart statefulset/textile-bot-host`.

### Moving staging from olympus

Do these once, in order. GKE runs central and the bot hosts from the first push to `main`, but
nothing reaches them until step 6.

Only voice opt-outs move. Staging's stored bots, workflows, their KV, and run history start empty
on `textile-storage-staging`: bots come back on their agents' next call, and workflows must be
published again. Step 4 lists what to republish, and step 8 keeps a copy of the old store.

1. Put the storage Worker's secret, from `packages/storage`, before CI's first storage deploy,
   which fails without it. Use the value in `textile-staging-storage-secret`:
   ```sh
   printf %s "$STORAGE_SECRET" | pnpm exec wrangler secret put STORAGE_SECRET --env staging
   ```
2. Put the site's secrets, from `apps/web`, before CI's first site deploy, which fails without
   them. The Access pair is a service token the Access application admits, such as the MCP
   clients' one:
   ```sh
   openssl rand -base64 32 | pnpm exec wrangler secret put SESSION_KEY --env staging
   pnpm exec wrangler secret put ACCESS_CLIENT_ID --env staging
   pnpm exec wrangler secret put ACCESS_CLIENT_SECRET --env staging
   ```
3. Stop staging's bot hosts on olympus, so no voice opt-out lands after the export: set
   `textile-bot-host`'s `replicas` to 0 in `argocd/textile/bot-host.yaml` in mia-cx/yggdrasil-spec
   and merge, since ArgoCD undoes a `kubectl scale`.
4. List the workflows on olympus, to publish again after step 7:
   ```sh
   kubectl -n textile exec deploy/textile-storage -- node_modules/.bin/wrangler d1 execute \
     textile-storage --local --persist-to /data \
     --command 'SELECT bot_id, name, enabled_revision IS NOT NULL AS enabled FROM workflows'
   ```
5. Copy the voice opt-outs from olympus's storage Worker, `textile-storage` in namespace
   `textile`, to `textile-storage-staging`. Bots come back online on their agents' next call, but
   a lost opt-out lets the bot hear that user again. The old store's D1 is a SQLite file under
   `/data/v3/d1/` in that pod, which wrangler reads with `--local --persist-to /data`. From
   `packages/storage`:

   ```sh
   cat > export.sql <<'SQL'
   SELECT 'INSERT OR IGNORE INTO voice_global_opt_outs (user_id) VALUES (' || quote(user_id) || ');' AS statement
   FROM voice_global_opt_outs
   UNION ALL
   SELECT 'INSERT OR IGNORE INTO voice_opt_outs (bot_id, guild_id, user_id) VALUES ('
     || quote(bot_id) || ', ' || quote(guild_id) || ', ' || quote(user_id) || ');'
   FROM voice_opt_outs
   SQL
   kubectl -n textile exec -i deploy/textile-storage -- sh -c \
     'node_modules/.bin/wrangler d1 execute textile-storage --local --persist-to /data --json --command "$(cat)"' \
     < export.sql | jq -r '.[0].results[].statement' > opt-outs.sql
   pnpm exec wrangler d1 execute textile-storage-staging --remote --env staging --file opt-outs.sql
   ```

   Skip the last command when `opt-outs.sql` is empty. Then check both tables' counts match:

   ```sh
   count='SELECT (SELECT count(*) FROM voice_global_opt_outs) AS global, (SELECT count(*) FROM voice_opt_outs) AS per_guild'
   kubectl -n textile exec deploy/textile-storage -- \
     node_modules/.bin/wrangler d1 execute textile-storage --local --persist-to /data --command "$count"
   pnpm exec wrangler d1 execute textile-storage-staging --remote --env staging --command "$count"
   ```

6. In Cloudflare, in this order, so the hostname is never public without Access: put the Access
   application on `staging.textile.cx`, add the Worker routes with no Worker for central's paths,
   then give tunnel `textile-staging` the public hostname `staging.textile.cx` with the service
   above. Remove olympus's `staging.textile.cx` DNS record from NetBird first, so mesh devices
   resolve the public one.
7. Re-run the newest `main` CI run's failed staging jobs, if any, and check staging. Without the
   service token Access answers with its sign-in; with it, central answers `{"ok":true}`:
   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://staging.textile.cx/health/ready   # 302 or 403
   curl -s -H "CF-Access-Client-Id: $TEXTILE_ACCESS_CLIENT_ID" \
     -H "CF-Access-Client-Secret: $TEXTILE_ACCESS_CLIENT_SECRET" \
     https://staging.textile.cx/health/ready   # {"ok":true}
   node scripts/login.mjs https://staging.textile.cx/mcp --replace
   ```
   Sign in to the site at `https://staging.textile.cx/access`, then call any tool with a test bot's
   token and watch the bot come online. Publish the workflows from step 4 again, then enable the
   ones step 4 lists as enabled with `discord_workflow_enable`, since a new publish starts
   disabled. Trigger one and check its run succeeds before step 8.
8. Retire olympus's staging. Keep a copy of the old store first, which wrangler reads back with
   `--local --persist-to`:
   ```sh
   kubectl -n textile exec deploy/textile-storage -- tar -C /data -cz . > textile-storage-olympus.tgz
   ```
   Then remove `argocd/textile` and its ArgoCD Application from mia-cx/yggdrasil-spec, close any
   open `textile-staging` pull request there, and delete this repository's `YGG_STAGING_TOKEN`
   Actions secret.

### Workflow routes on Workers for Platforms

Two Workers run staging's inbound workflow routes in dispatch namespace `textile-staging`
(`9b414247-a1f9-4129-87a6-c3e451482cc4`), as
[the design](../apps/docs/research/workers-for-platforms.md) describes:

| Worker | Source | Does |
| --- | --- | --- |
| `textile-broker-staging` | `apps/broker`, `env.staging` | The namespace's outbound Worker, and the `Bot` Durable Object, one per bot |
| `textile-dispatch-staging` | `apps/dispatch`, `env.staging` | Uploads each revision as user Worker `wf-<workflow ID>-<revision>-<runtime version>` before it is enabled, runs it for `/workflows/*`, and records the run. It deletes a disabled or deleted workflow's Workers at once, and a replaced revision's five minutes later. Hourly, it also deletes every `wf-` Worker no enabled revision under the current runtime is named by and not uploaded in the last hour, at most 25 a sweep, so the namespace needs no cleanup by hand |

`staging-workflows` in `ci.yml` deploys both on every push to `main`, but only while the
repository variable `WORKFLOW_DISPATCH` is `on`. Until the owner points the route at the dispatch
Worker (step 6), route requests still reach bot hosts through the Tunnel. Do these once, in order:

1. Create an account API token (Manage Account, Account API Tokens) with the role **Workers
   Namespace Editor**, scoped to Specified Namespaces: `textile-staging`. It uploads and deletes
   user Workers in that namespace and nothing else.
2. Put the secrets, from a checkout of `main` after `pnpm install && pnpm build`. Both Workers
   declare them in `secrets.required`, and Wrangler refuses a first deploy without them, so they
   go first: `wrangler secret put` creates each Worker as an empty draft that holds them.
   `BOT_TOKEN_KEY` and `WORKFLOW_SECRET_KEY` are derived from the vault key, so the broker can open
   bot tokens and workflow secrets but never Gateway sessions:
   ```sh
   for key in BOT_TOKEN_KEY WORKFLOW_SECRET_KEY; do
     gcloud secrets versions access latest --secret textile-staging-token-vault-key --project textile-515510 \
       | node packages/bot-host/scripts/broker-key.ts "$key" \
       | (cd apps/broker && pnpm exec wrangler secret put "$key" --env staging)
   done
   for app in broker dispatch; do
     gcloud secrets versions access latest --secret textile-staging-storage-secret --project textile-515510 \
       | (cd "apps/$app" && pnpm exec wrangler secret put STORAGE_SECRET --env staging)
   done
   (cd apps/dispatch && pnpm exec wrangler secret put CLOUDFLARE_NAMESPACE_TOKEN --env staging)
   ```
   The last one asks for the token from step 1. A broker deployed before `WORKFLOW_SECRET_KEY`
   existed needs only that one put, before CI deploys a broker that requires it.
3. Deploy both Workers once by hand, the broker first, since the dispatch Worker's bindings name
   it:
   ```sh
   (cd apps/broker && pnpm exec wrangler deploy --env staging)
   (cd apps/dispatch && pnpm exec wrangler deploy --env staging)
   ```
   If either fails for permissions, the token in `CLOUDFLARE_API_TOKEN` also needs to deploy a
   Worker with a dispatch namespace binding and a Durable Object.
4. Set the repository variable `WORKFLOW_DISPATCH` to `on` (Settings, Secrets and variables,
   Actions, Variables), so CI keeps both Workers on `main`.
5. Seal bot tokens and workflow secrets under the keys the broker opens. Bot hosts read both kinds
   of envelope but keep sealing the old kind until told otherwise, so a rolling upgrade's older
   hosts can read everything. Once every bot host runs this commit, set `TOKEN_VAULT_DERIVED_KEYS`
   to `true` in `deploy/staging/bot-host.yaml` and merge it. Bot hosts then seal under the derived
   keys, and as each one starts it seals every stored token and secret again in the background.
   Before step 6, check both of these, in order:
   1. Every bot host runs with the setting, so none still seals the old way. The rollout must be
      done, and every pod must print `true`:
      ```sh
      kubectl -n textile-staging rollout status statefulset/textile-bot-host
      kubectl -n textile-staging get pods -l app=textile-bot-host -o \
        jsonpath='{range .items[*]}{.metadata.name} {.spec.containers[0].env[?(@.name=="TOKEN_VAULT_DERIVED_KEYS")].value}{"\n"}{end}'
      ```
   2. Storage holds no envelope the broker can't open. From `packages/storage`, both counts must
      be 0:
      ```sh
      pnpm exec wrangler d1 execute textile-storage-staging --remote --env staging --command \
        "SELECT (SELECT count(*) FROM bots WHERE substr(sealed_token, 1, 3) = 'v1.') AS tokens,
                (SELECT count(*) FROM workflow_secrets WHERE substr(sealed_value, 1, 3) = 'v1.') AS secrets"
      ```
      A host that started while an older one still sealed the old way can leave some behind. Then
      restart the bot hosts, so each seals again as it starts, wait for the rollout, and count
      again: `kubectl -n textile-staging rollout restart statefulset/textile-bot-host`.
6. Switch: in the `textile.cx` zone's Workers Routes, point `staging.textile.cx/workflows/*` at
   `textile-dispatch-staging` instead of no Worker. Access keeps bypassing the path. Call an
   enabled workflow's route, then check its run with `discord_workflow_logs`. The first request
   to each revision uploads its user Worker, so it takes a second or two longer. To switch back,
   point the route at no Worker again.
7. Test the namespace token's reach: upload, with the token from step 1, a user Worker that
   binds D1 `textile-storage-staging`. If Cloudflare accepts it, the token reaches data outside
   the namespace, and production's namespace and data need an account of their own:
   ```sh
   printf 'export default { fetch: () => new Response("x") }' > probe.js
   curl -sS -X PUT -H "Authorization: Bearer $NAMESPACE_TOKEN" \
     "https://api.cloudflare.com/client/v4/accounts/492214885e7a580ccc1d141dfdb4dc5f/workers/dispatch/namespaces/textile-staging/scripts/binding-probe" \
     -F 'metadata={"main_module":"probe.js","compatibility_date":"2026-10-01","bindings":[{"type":"d1","name":"DB","id":"5d6046e0-2a5b-440b-a81e-6afbe2c11ccb"}]};type=application/json' \
     -F 'probe.js=@probe.js;type=application/javascript+module'
   ```
   Delete `binding-probe` from the namespace afterwards if it was created.

### Workflow events and schedules on Workers for Platforms

The dispatch Worker also runs workflows' Gateway events and fires their schedules. Bot hosts keep
each bot's Gateway connection, choose which workflows hear an event, and post each run to
`https://staging-dispatch.textile.cx/runs`, one at a time per guild, DM channel, or interaction
line, as they order runs today. Slash commands and autocomplete don't wait. The dispatch Worker
answers once the run ends, and records it. Its cron trigger fires every schedule's due ticks each
minute, each at most once (`advanceScheduleCursor`), whether or not the bot's Gateway connection
is up.

The same setting moves the rest of the agent code there too. Each `discord_script_run` script, and
each probe publishing loads a workflow in, is posted to `/scripts`, which uploads it as a user
Worker of its own (`script-<run ID>` or `probe-<run ID>`), runs it once, and deletes it. Each is
tagged with its hour, and once an hour the cron trigger deletes the hour two hours back, so a
Worker whose deletion failed is gone soon after. A script acts with the bot's stored token, which
agent calls keep current, and gets no KV, presence, or secrets, as on bot hosts; a probe may call
nothing. So bot hosts with the setting run no agent code.

Two settings switch it on, and they change together, in one pull request: bot hosts with
`WORKFLOW_DISPATCH_URL` post events and fire no schedules, and the dispatch Worker with
`FIRE_SCHEDULES` set to `on` fires them. Until both switch, events and schedules run on the bot
hosts. A tick fires at most once whichever side fires it, so the moment between the two deploys
is safe: a tick neither side fires catches up at the next minute.

Do these once, in order, after the route switch above:

1. In Cloudflare Access, add the hostname `staging-dispatch.textile.cx` to the application that
   admits the bot hosts' service token at `staging-storage.textile.cx`. Bot hosts send that token
   here too.
2. Add a proxied DNS record for `staging-dispatch` in `textile.cx`, as for `staging-storage`. The
   dispatch Worker's route for it deploys with the Worker.
3. Make `DISPATCH_SECRET`, which bot hosts post runs with, and put it in both places:
   ```sh
   openssl rand -base64 32 | tr -d '\n' > dispatch-secret
   gcloud secrets create textile-staging-dispatch-secret --project textile-515510 --data-file dispatch-secret
   (cd apps/dispatch && pnpm exec wrangler secret put DISPATCH_SECRET --env staging < ../../dispatch-secret)
   rm dispatch-secret
   ```
   Then grant the bot hosts' service account `textile-staging-bot-host@textile-515510.iam.gserviceaccount.com`
   the Secret Accessor role on it, as on the other `textile-staging-*` secrets.

   Give the dispatch Worker the bundling Worker's secret too. It builds any revision stored
   before revisions kept bundles from its source, as bot hosts do; without it, such a revision's
   runs fail and say to publish it again:
   ```sh
   gcloud secrets versions access latest --secret textile-staging-bundler-secret --project textile-515510 \
     | (cd apps/dispatch && pnpm exec wrangler secret put BUNDLER_SECRET --env staging)
   ```
4. Check the dispatch Worker lets a bot host in. Without the secret it answers 401; with it, a
   `GET` answers 405:
   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' \
     -H "CF-Access-Client-Id: $STORAGE_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $STORAGE_ACCESS_CLIENT_SECRET" \
     -H "Authorization: Bearer $(gcloud secrets versions access latest --secret textile-staging-dispatch-secret --project textile-515510)" \
     https://staging-dispatch.textile.cx/runs   # 405
   ```
5. Switch, in one pull request:
   - In `deploy/staging/secrets.yaml`, mount `textile-staging-dispatch-secret` for
     `textile-bot-host` at `path: DISPATCH_SECRET`.
   - In `deploy/staging/bot-host.yaml`, set `WORKFLOW_DISPATCH_URL` to
     `https://staging-dispatch.textile.cx`.
   - In `apps/dispatch/wrangler.jsonc`, set `env.staging.vars.FIRE_SCHEDULES` to `on`.

   Once it deploys, send a message a workflow listens for, run one of its slash commands, and wait
   for a schedule tick; check each run with `discord_workflow_logs`. To switch back, revert that
   pull request.

### Bots' databases on staging

The dispatch Worker creates each bot's D1 database, `textile-staging-bot-<bot ID>`, the first time
one of its workflows declares it, and runs `discord_database_query` against it. Both go through
D1's API with `CLOUDFLARE_D1_TOKEN`, which is optional: without it, those runs fail and say so.

1. Create an account API token (Manage Account, Account API Tokens) with the permission
   **D1 Edit** on this account, and put it on the dispatch Worker:
   ```sh
   (cd apps/dispatch && pnpm exec wrangler secret put CLOUDFLARE_D1_TOKEN --env staging)
   ```
2. Publish a workflow with `database: true`, enable it, and run it. Its run should complete, the
   database should appear under Workers & Pages, D1, and `discord_database_query` should read it.

### Discord Activities on staging

The dispatch Worker serves workflows' Discord Activities on their own hostname,
`staging-activities.textile.cx` (`ACTIVITY_HOST` in `apps/dispatch/wrangler.jsonc`), at
`/<bot ID>/<workflow name>/`, so an Activity's code never runs on `staging.textile.cx` beside the
website's session and Access's cookie. Its Worker route deploys with the dispatch Worker; the
hostname needs the rest. [The design](../apps/docs/research/discord-activities.md) explains it.
Do these once, after the switches above:

1. Add a proxied DNS record for `staging-activities` in `textile.cx`, as for `staging-dispatch`.
2. Keep it outside Cloudflare Access: Discord's proxy fetches it with no Access credentials, and
   each request authenticates itself with the user's Discord token. If an Access application
   covers it, as one on `*.textile.cx` would, add a Bypass policy for `staging-activities.textile.cx`,
   as `/workflows/*` has on `staging.textile.cx`.
3. Tell bot hosts the hostname, so publishing accepts Activities and shows their URL mapping
   target: in `deploy/staging/bot-host.yaml`, set `ACTIVITY_HOST` to
   `staging-activities.textile.cx`, beside `WORKFLOW_DISPATCH_URL`.
4. Check it: publish a workflow with an `activity` holding `index.html`, enable it, and open
   `https://staging-activities.textile.cx/<bot ID>/<name>/`, which should serve the file. Then
   follow "Discord Activities" in the workflows docs with a test application.

Production repeats these for `activities.textile.cx` once production runs workflows on Workers for
Platforms.

### Central on Cloudflare

Central is the auth server Worker, as [the design](../apps/docs/research/central-on-workers.md)
describes. On staging it is `textile-auth-staging` (`apps/auth`, `env.staging`): it serves
sign-in, `/mcp`, `/voice`, `/workflows/*`, and `/health/*` on `staging.textile.cx`, and reaches
each bot host through the Tunnel at a hostname of its own:

| Bot host | Tunnel hostname | Service |
| --- | --- | --- |
| `textile-bot-host-0` | `staging-bot-host-0.textile.cx` | `http://textile-bot-host-0.textile-bot-host.textile-staging.svc.cluster.local:3000` |
| `textile-bot-host-1` | `staging-bot-host-1.textile.cx` | `http://textile-bot-host-1.textile-bot-host.textile-staging.svc.cluster.local:3000` |

`staging-central` in `ci.yml` deploys it on every push to `main` while the repository variable
`CENTRAL_WORKER` is `on`, which it is. Its routes on `staging.textile.cx` are pointed at it by
hand, as the dispatch Worker's are, so a deploy never moves them. The site signs people in through
it with its `AUTH` binding, so the site's staging deploy fails while `textile-auth-staging`
doesn't exist.

Cloudflare Access application `bec21604…` covers both Tunnel hostnames and admits only central's
service token, `8de2c039…`, whose ID and secret are in Secret Manager as
`textile-staging-central-access-client-id` and `textile-staging-central-access-client-secret`.
Bot hosts let `cloudflared` in. Without the service token, Access answers 403; with it, a bot host
answers 401 to a request without `BOT_HOST_SECRET`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "CF-Access-Client-Id: $(gcloud secrets versions access latest --secret textile-staging-central-access-client-id --project textile-515510)" \
  -H "CF-Access-Client-Secret: $(gcloud secrets versions access latest --secret textile-staging-central-access-client-secret --project textile-515510)" \
  -X POST https://staging-bot-host-0.textile.cx/mcp   # 401
```

The Worker's own requests take this same public path, Access included, because it runs with
`global_fetch_strictly_public`; without the flag, a fetch to its own zone would go straight to the
Tunnel and skip Access.

The Worker's secrets are copies of Secret Manager's. To put them again, as after a rotation, run
this from `apps/auth` after `pnpm install && pnpm build`. On a Worker that doesn't exist yet,
`wrangler secret put` creates it as an empty draft that holds them, which a first deploy needs:

```sh
for pair in OAUTH_ENCRYPTION_KEY:oauth-encryption-key DISCORD_OAUTH_CLIENT_SECRET:oauth-client-secret \
  DISCORD_OAUTH_ALLOWED_USER_IDS:allowed-user-ids DISCORD_COMMUNITY_BOT_TOKEN:community-bot-token \
  DISCORD_COMMUNITY_GUILD_ID:community-guild-id DISCORD_COMMUNITY_WAITLIST_ROLE_ID:community-waitlist-role-id \
  BOT_HOST_SECRET:bot-host-secret STORAGE_SECRET:storage-secret \
  BOT_HOST_ACCESS_CLIENT_ID:central-access-client-id BOT_HOST_ACCESS_CLIENT_SECRET:central-access-client-secret; do
  gcloud secrets versions access latest --secret "textile-staging-${pair#*:}" --project textile-515510 \
    | pnpm exec wrangler secret put "${pair%%:*}" --env staging
done
```

`OAUTH_ENCRYPTION_KEY` is the Deployment's own, so relay tokens it issued keep working on the
Worker. Signing in at `https://staging.textile.cx/access` registers a client and redeems its code
through the Worker, by the site's `AUTH` binding.

Central's routes on `staging.textile.cx` point at `textile-auth-staging`: `/mcp`, `/voice*`,
`/register`, `/authorize*`, `/token`, `/auth/discord/*`, `/.well-known/*`, `/health/*`, and
`/workflows/*`, until [the dispatch switch](#workflow-routes-on-workers-for-platforms) points
that last one at `textile-dispatch-staging`. `staging.textile.cx` is a proxied `AAAA` record to
`100::`, the Tunnel carries only the bot hosts' hostnames, bot hosts admit only `cloudflared` and
each other, and no central runs on GKE.

To check staging end to end, run this. `TEST_BOT_TOKEN` is a test bot's token, `TEST_GUILD_ID` the
ID of a server it's in, and the Access pair the MCP clients' service token. The check signs in to
its own file, so your saved relay login stays as it is:

```sh
check_login="$(mktemp -d)/login.json"
node scripts/login.mjs https://staging.textile.cx/mcp --output "$check_login"
headers=(
  -H "CF-Access-Client-Id: $TEXTILE_ACCESS_CLIENT_ID"
  -H "CF-Access-Client-Secret: $TEXTILE_ACCESS_CLIENT_SECRET"
  -H "Authorization: Bearer $(jq -r .access_token "$check_login")"
  -H "X-Discord-Bot-Token: $TEST_BOT_TOKEN"
)
mcp() {
  curl -s "${headers[@]}" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2025-06-18' -d "$1" https://staging.textile.cx/mcp
}
curl -s "${headers[@]}" https://staging.textile.cx/health/ready   # {"ok":true}
# The bot host's MCP server answers, as "textile".
mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}' \
  | grep -o '"serverInfo":{[^}]*}'
# The bot's own user, from Discord.
mcp '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"discord_api_read","arguments":{"operationId":"get_my_user"}}}'
# The bot host answers the upgrade itself, so its status and body come back.
voice() {
  curl -s --http1.1 --max-time 5 -w '\n%{http_code}\n' "${headers[@]}" \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    "https://staging.textile.cx/voice?guild_id=$TEST_GUILD_ID&codec=opus"
}
voice   # {"error":"not_joined",...} then 409, while the bot is in no voice channel there
```

Joining a voice channel in that server with `discord_voice_join` makes `voice` answer `101`, and
curl gives up on the open socket after five seconds. Any other answer names where the hop failed:
503 `bot_host_unavailable` is the Tunnel or the pod, 502 `bot_host_rejected_central` a
`BOT_HOST_SECRET` that differs between the Worker and the bot hosts, and Access's 403 page the
Worker's service token. 400 `invalid_request` means the query lacks a server ID. Last, call an
enabled workflow's route, and delete `$check_login`.

#### Tools on the Worker

`TOOLS_ON_WORKER` in `env.staging.vars` in `apps/auth/wrangler.jsonc` says which MCP messages run
on the Worker rather than on the bot host:

| Setting | On the Worker | On the bot host |
| --- | --- | --- |
| `off` | nothing | every message |
| `api` | the Discord API tools, their calls through the broker's `Bot` object for each bot | every other message |
| `all` | every message, scripts and workflows through the bundling and dispatch Workers | the voice tools' calls, and voice sockets |

Whatever the setting, the Worker binds the broker, `textile-broker-staging`, which `staging-central` in
`ci.yml` deploys just before it, from the same commit. The broker refuses to deploy without its
secrets, so put them first, from `apps/broker` after `pnpm install && pnpm build`, if they aren't
there already (`pnpm exec wrangler secret list --env staging`):

```sh
for key in BOT_TOKEN_KEY WORKFLOW_SECRET_KEY; do
  gcloud secrets versions access latest --secret textile-staging-token-vault-key --project textile-515510 \
    | node ../../packages/bot-host/scripts/broker-key.ts "$key" \
    | pnpm exec wrangler secret put "$key" --env staging
done
gcloud secrets versions access latest --secret textile-staging-storage-secret --project textile-515510 \
  | pnpm exec wrangler secret put STORAGE_SECRET --env staging
```

To run the Discord API tools here, set `TOOLS_ON_WORKER` to `api` in a pull request. Once it
deploys, the end to end check's `get_my_user` call runs on the Worker: the bot host's logs show no
request for it. To turn them off, set it back.

`all` runs scripts and publish probes on the dispatch Worker, so it waits for
[workflows on Workers for Platforms](#workflow-routes-on-workers-for-platforms): the dispatch
Worker must exist before anything binds it. Once it does:

1. Put the Worker's two new secrets, from `apps/auth`:
   ```sh
   gcloud secrets versions access latest --secret textile-staging-bundler-secret --project textile-515510 \
     | pnpm exec wrangler secret put BUNDLER_SECRET --env staging
   gcloud secrets versions access latest --secret textile-staging-dispatch-secret --project textile-515510 \
     | pnpm exec wrangler secret put DISPATCH_SECRET --env staging
   ```
2. In one pull request, add `env.staging.services` entries `{ "binding": "BUNDLER", "service":
   "textile-bundler-staging" }` and `{ "binding": "DISPATCH", "service":
   "textile-dispatch-staging" }`, set `ACTIVITY_HOST` to `staging-activities.textile.cx`, and set
   `TOOLS_ON_WORKER` to `all`.

Once it deploys, the end to end check's `initialize` answers from the Worker, and only voice
reaches a bot host: publish and enable a workflow, set a secret, and run a script, and the bot
host's logs show none of them. Setting it back to `api` switches back.

## The old relay on olympus

Public routing and Athena's forwarding units live in `mia-cx/yggdrasil-spec`.
The public IngressRoute targets the native `discord-mcp-relay` Service.
Read `DIRECTION.md` before changing deployment targets. The old Athena PAT/OIDC
stack and its data remain intact but receive no public traffic. Preserve that
data independently; restoring its route needs an explicit recovery decision.
