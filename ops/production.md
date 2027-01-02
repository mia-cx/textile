This is the internal runbook for textile.cx; it lives outside `apps/docs/content/`, so the docs site never publishes it.

# Textile production

The generic setup, with what each setting means, is
[the operating guide](../apps/docs/content/operating.md#the-auth-server-and-the-site-on-cloudflare). This file holds
the values and steps for Textile's own deployment.

In zsh, a Mac's default shell, run `setopt interactive_comments` before you paste anything from here:
without it, zsh runs a comment as a command.

## Where it runs

| What | Value |
| --- | --- |
| Cloudflare account | `492214885e7a580ccc1d141dfdb4dc5f` |
| Cloudflare zone | `textile.cx` |
| Central, with the auth server | `textile-auth-production` (`apps/auth`, `env.production`) |
| Site Worker | `textile-web-production` (`apps/web`, `env.production`), the dashboard included |
| Storage Worker | `textile-storage-production` (`packages/storage`) at `https://storage.textile.cx`, D1 `textile-storage` |
| Bundling Worker | `textile-bundler-production` (`apps/bundler`), no hostname: central and the dispatch Worker reach it through service bindings |
| Broker | `textile-broker-production` (`apps/broker`), no hostname |
| Dispatch Worker | `textile-dispatch-production` (`apps/dispatch`) at `https://dispatch.textile.cx`, `https://activities.textile.cx`, and `textile.cx/workflows/*`, with dispatch namespace `textile` |
| Bot hosts and cloudflared | `deploy/production/`, on GKE cluster `textile`, project `textile-515510`, region `us-east1`, namespace `textile` |
| Pod service account | `textile-bot-host`, as `textile-bot-host@textile-515510.iam.gserviceaccount.com` |
| Tunnel | `textile-production`, remotely managed, to each bot host at `bot-host-0.textile.cx` and `bot-host-1.textile.cx` |
| Bot hosts' secrets | Secret Manager, `projects/textile-515510/secrets/textile-*`, without `textile-staging-*` |
| Deployer | `textile-deployer@textile-515510.iam.gserviceaccount.com`, only from `deploy.yml` on `main` |
| Waitlist database | D1 `textile-waitlist`, ID `6e6f6d22-462b-42bf-aa32-6cef24e83d5f`, location `enam` |
| Discord application | `1162037890742759424` |
| Textile Discord server | `1354453764391702748` |
| Waitlist role | `1569097252096446476` |
| Default roles | `1573974013250764880`, `1573980050297065551`, `1573981503334121505`: the Levels, Notifications, and Pronouns dividers |

The Discord IDs are `env.production.vars` in `apps/auth/wrangler.jsonc`, and the database is its
`env.production.d1_databases`. Central takes its paths on `textile.cx` with routes, and the dispatch
Worker takes `/workflows/*`. Both lists are in their `wrangler.jsonc`, so a release sets them, and a
route changed in the dashboard lasts only until the next one. The site owns every other path as a
custom domain, and reaches central through its `AUTH` service binding to `textile-auth-production`.
The site also owns `www.textile.cx` as a custom domain; its Worker returns a 301 to `textile.cx`,
keeping the path and query without a dashboard redirect rule.

## One-time setup

Production runs what [staging](#staging) runs, and the first release after this setup deploys all of
it. These steps create what that release needs. Do them in order: each hostname gets its Cloudflare
Access application before anything makes it resolve.

Nothing here changes what `textile.cx` serves. Merge no release before the last step: a deploy stops
partway where a Worker's required secret is missing.

| Hostname | Goes to | Guarded by | Made by |
| --- | --- | --- | --- |
| `textile.cx` central paths, `textile.cx/workflows/*` | central, the dispatch Worker | the allowlist and invites; each workflow's own checks | the release (Worker routes) |
| `storage.textile.cx`, `dispatch.textile.cx` | storage, the dispatch Worker | Access, bot hosts' service token, and each Worker's secret | the release (custom domains) |
| `bot-host-0.textile.cx`, `bot-host-1.textile.cx` | bot hosts, through the Tunnel | Access, central's service token, and `BOT_HOST_SECRET` | step 5 |
| `activities.textile.cx` | the dispatch Worker, Activities only | public: each request carries the user's Discord token | the release (custom domain) |

### 1. Know what staging can reach

Staging's dispatch Worker holds two tokens that reach every D1 database on this Cloudflare account,
so they reach production's while the two environments share it:

- `CLOUDFLARE_NAMESPACE_TOKEN`, through a user Worker it uploads. Its scope limits which user Workers
  it can write, not which databases they bind
  ([tested on staging](#workflow-routes-on-workers-for-platforms)).
- `CLOUDFLARE_D1_TOKEN`, directly. D1 Edit is granted per account.

Both can read and change what a database holds. Bot tokens, workflow secrets, and what each published
revision is and may do are sealed in storage's database, under keys no database holds: a token or
secret can't be read there, and a sealed revision runs only as it was published. Everything else
there, and in bots' own databases, can be read and changed.
[Sealing revisions](#sealing-revisions) covers the revisions published before that.

The owner accepts this: production and staging share the account. So guard staging's two tokens as
production's own, and keep them only on staging's dispatch Worker.

### 2. Prepare a shell

Create a Cloudflare API token for this setup, and delete it after step 5, with these permissions:

- Account `492214885e7a580ccc1d141dfdb4dc5f`: Access: Apps and Policies, Edit; Access: Service
  Tokens, Edit; Cloudflare Tunnel, Edit.
- Zone `textile.cx`: Zone, Read; DNS, Edit.

From the root of a checkout of `main`, install, build, and sign in to Google Cloud as a project owner
and to Cloudflare:

```sh
pnpm install --frozen-lockfile && pnpm build
gcloud auth login
pnpm --dir apps/auth exec wrangler login
```

Then define these in one shell, still at the root, and keep it open. Every command in steps 2 to 8
runs there, and none prints a secret.

```sh
export CLOUDFLARE_ACCOUNT_ID=492214885e7a580ccc1d141dfdb4dc5f
API=https://api.cloudflare.com/client/v4
printf 'Setup token: '; read -rs SETUP_TOKEN; echo
cf() { curl -sS --fail-with-body -H "Authorization: Bearer $SETUP_TOKEN" -H 'Content-Type: application/json' "$@"; }
# Reads a value on stdin into production's Secret Manager secret textile-<name>. Refuses an empty one.
keep() {
  value="$(cat)"
  if [ -z "$value" ]; then echo "No value for textile-$1; nothing saved." >&2; return 1; fi
  printf %s "$value" | gcloud secrets versions add "textile-$1" --project textile-515510 --data-file=-
}
# Writes textile-<name>'s value to stdout, for a pipe.
secret() { gcloud secrets versions access latest --secret "textile-$1" --project textile-515510; }
```

Check that none of the secrets has a value yet. Step 3 replaces any that does, and a vault key replaced
that way makes every stored bot token unreadable ([changing it](#changing-the-vault-key) doesn't):

```sh
for name in token-vault-key bot-host-secret storage-secret bundler-secret dispatch-secret; do
  echo "$name: $(gcloud secrets versions list "textile-$name" --project textile-515510 --format='value(name)' | wc -l)"   # 0
done
```

### 3. Make the fresh secrets

These five are new. Never copy staging's: a shared value would let one environment into the other.

```sh
for name in token-vault-key bot-host-secret storage-secret bundler-secret dispatch-secret; do
  openssl rand -base64 32 | tr -d '\n' | keep "$name"
done
```

Save the vault key in the password manager as "Textile production TOKEN_VAULT_KEY". Losing it loses
every stored bot token, workflow secret, and Gateway session. `secret token-vault-key` prints it, so
run that only in your own terminal.

Then list who may use Textile, as comma-separated Discord user IDs with no spaces. Step 7 replaces
central's current list with this one, so include everyone already on it. The current list can't be
read back:

```sh
printf 'User IDs: '; read -r ids
if printf %s "$ids" | grep -Eqx '[0-9]{17,21}(,[0-9]{17,21})*'; then printf %s "$ids" | keep allowed-user-ids
else echo 'Not saved: that is not a comma-separated list of Discord user IDs.' >&2; fi
unset ids
```

One malformed ID would stop central from starting, sign-in included, so only a well-formed list is
saved.

### 4. Put Access in front of the machine hostnames

Two service tokens: one for bot hosts to reach storage and the dispatch Worker, and one for central
to reach bot hosts. Cloudflare shows a token's secret once, so each goes straight to Secret Manager.
They don't expire, because an expired one would cut production off with no warning.

```sh
service_token() {   # <name> <secret prefix>: prints only the token's ID
  made="$(cf -X POST "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/access/service_tokens" \
    --data "$(jq -n --arg name "$1" '{name: $name, duration: "forever"}')")" || { printf '%s\n' "$made" >&2; return 1; }
  printf %s "$made" | jq -j '.result.client_id // empty' | keep "$2-client-id" >&2
  printf %s "$made" | jq -j '.result.client_secret // empty' | keep "$2-client-secret" >&2
  printf %s "$made" | jq -r .result.id
  unset made
}
access_app() {   # <name> <service token ID> <hostname> <hostname>
  cf -X POST "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/access/apps" --data "$(
    jq -n --arg name "$1" --arg token "$2" --arg first "$3" --arg second "$4" '{
      name: $name, type: "self_hosted", domain: $first,
      destinations: [{type: "public", uri: $first}, {type: "public", uri: $second}],
      policies: [{name: $name, decision: "non_identity", precedence: 1,
        include: [{service_token: {token_id: $token}}]}]
    }')" | jq '.result | {id, destinations, policies: [.policies[] | {decision, include}]}'
}
bot_hosts_token="$(service_token textile-production-bot-hosts storage-access)"
central_token="$(service_token textile-production-central central-access)"
access_app textile-production-storage "$bot_hosts_token" storage.textile.cx dispatch.textile.cx
access_app textile-production-bot-hosts "$central_token" bot-host-0.textile.cx bot-host-1.textile.cx
```

Each `access_app` must print both hostnames and one `non_identity` policy naming its token. Don't go
on until both do.

### 5. Create the Tunnel

The Tunnel gives each bot host a hostname. Its DNS records come last:

```sh
tunnel="$(cf -X POST "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/cfd_tunnel" \
  --data '{"name":"textile-production","config_src":"cloudflare"}' | jq -r .result.id)"
cf "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/cfd_tunnel/$tunnel/token" | jq -j '.result // empty' | keep tunnel-token
cf -X PUT "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/cfd_tunnel/$tunnel/configurations" --data '{"config":{"ingress":[
  {"hostname":"bot-host-0.textile.cx","service":"http://textile-bot-host-0.textile-bot-host.textile.svc.cluster.local:3000"},
  {"hostname":"bot-host-1.textile.cx","service":"http://textile-bot-host-1.textile-bot-host.textile.svc.cluster.local:3000"},
  {"service":"http_status:404"}]}}' | jq .success
zone="$(cf "$API/zones?name=textile.cx" | jq -r '.result[0].id')"
for host in bot-host-0 bot-host-1; do
  cf -X POST "$API/zones/$zone/dns_records" --data "$(jq -n --arg name "$host.textile.cx" \
    --arg target "$tunnel.cfargotunnel.com" '{type: "CNAME", name: $name, content: $target, proxied: true}')" | jq .success
done
```

Access must already answer for both, before any bot host runs:

```sh
for host in bot-host-0 bot-host-1; do
  curl -s -o /dev/null -w "$host %{http_code}\n" "https://$host.textile.cx/mcp"   # 403
done
```

If either answers anything else, delete its DNS record and fix the application. Then delete the setup
token in the dashboard and run `unset SETUP_TOKEN`.

### 6. Create the database, the namespace, and the dispatch Worker's tokens

```sh
(cd packages/storage && pnpm exec wrangler d1 create textile-storage --location enam)
(cd apps/dispatch && pnpm exec wrangler dispatch-namespace create textile)
```

Keep the `database_id` for step 8. If the first command offers to add the database to the config,
decline.

In the dashboard, under Manage Account, Account API Tokens, create two tokens of production's own:

- `textile-production-namespace`: the role **Workers Namespace Editor**, scoped to Specified
  Namespaces: `textile`. It uploads and deletes user Workers there, and binds bots' databases to them.
- `textile-production-d1`: the permission **D1 Edit** on this account. It creates and queries bots'
  databases.

### 7. Put the Workers' secrets

`wrangler secret put` creates each Worker that doesn't exist yet as an empty draft with no hostname,
which holds its secrets until the release. On `textile-auth-production`, which is live, each put
takes effect at once. The code running there ignores all of them but the allowlist.

| Worker | Secret | Value |
| --- | --- | --- |
| `textile-storage-production` (`packages/storage`) | `STORAGE_SECRET` | `textile-storage-secret` |
| `textile-bundler-production` (`apps/bundler`) | `BUNDLER_SECRET` | `textile-bundler-secret` |
| `textile-broker-production` (`apps/broker`) | `STORAGE_SECRET` | `textile-storage-secret` |
| | `BOT_TOKEN_KEY`, `WORKFLOW_SECRET_KEY` | derived from `textile-token-vault-key` |
| `textile-dispatch-production` (`apps/dispatch`) | `STORAGE_SECRET` | `textile-storage-secret` |
| | `BUNDLER_SECRET` | `textile-bundler-secret` |
| | `DISPATCH_SECRET` | `textile-dispatch-secret` |
| | `CLOUDFLARE_NAMESPACE_TOKEN`, `CLOUDFLARE_D1_TOKEN` | step 6's tokens |
| `textile-auth-production` (`apps/auth`) | `BOT_HOST_SECRET` | `textile-bot-host-secret` |
| | `BOT_HOST_ACCESS_CLIENT_ID`, `BOT_HOST_ACCESS_CLIENT_SECRET` | `textile-central-access-client-id`, `textile-central-access-client-secret` |
| | `STORAGE_SECRET` | `textile-storage-secret` |
| | `BUNDLER_SECRET` | `textile-bundler-secret` |
| | `DISPATCH_SECRET` | `textile-dispatch-secret` |
| | `DISCORD_OAUTH_ALLOWED_USER_IDS` | `textile-allowed-user-ids` |

```sh
# <directory> <variable>, with the value on stdin. Refuses an empty one, so a failed read of Secret
# Manager never blanks a live secret.
put() {
  value="$(cat)"
  if [ -z "$value" ]; then echo "No value for $2; nothing put." >&2; return 1; fi
  printf %s "$value" | pnpm --dir "$1" exec wrangler secret put "$2" --env production
}
secret storage-secret | put packages/storage STORAGE_SECRET
secret bundler-secret | put apps/bundler BUNDLER_SECRET
secret storage-secret | put apps/broker STORAGE_SECRET
for key in BOT_TOKEN_KEY WORKFLOW_SECRET_KEY; do
  secret token-vault-key | node packages/bot-host/scripts/broker-key.ts "$key" | put apps/broker "$key"
done
secret storage-secret | put apps/dispatch STORAGE_SECRET
secret bundler-secret | put apps/dispatch BUNDLER_SECRET
secret dispatch-secret | put apps/dispatch DISPATCH_SECRET
# Step 6's two tokens, each pasted at the prompt.
for name in CLOUDFLARE_NAMESPACE_TOKEN CLOUDFLARE_D1_TOKEN; do
  printf '%s: ' "$name"; read -rs token; echo; printf %s "$token" | put apps/dispatch "$name"; unset token
done
secret bot-host-secret | put apps/auth BOT_HOST_SECRET
secret central-access-client-id | put apps/auth BOT_HOST_ACCESS_CLIENT_ID
secret central-access-client-secret | put apps/auth BOT_HOST_ACCESS_CLIENT_SECRET
secret storage-secret | put apps/auth STORAGE_SECRET
secret bundler-secret | put apps/auth BUNDLER_SECRET
secret dispatch-secret | put apps/auth DISPATCH_SECRET
secret allowed-user-ids | put apps/auth DISCORD_OAUTH_ALLOWED_USER_IDS
```

`broker-key.ts` derives each of the broker's keys from the vault key with HKDF, as bot hosts do with
`TOKEN_VAULT_DERIVED_KEYS` on, so the broker opens bot tokens and workflow secrets but never Gateway
sessions. [Changing the vault key](#changing-the-vault-key) says when to put both again.

Bot hosts and cloudflared read theirs from Secret Manager, as `deploy/production/secrets.yaml` lists:
those from step 3 except the bundler's, `textile-allowed-user-ids`, `textile-storage-access-client-id` and `-secret`,
and `textile-tunnel-token`. Each needs a value before the release, or the pods never start.

**Keep these four.** They are already on production's Workers and can't be read back, so leave them
alone. Nothing mounts `textile-oauth-encryption-key`, `textile-oauth-client-secret`, or the
`textile-community-*` secrets in Secret Manager, so those stay empty.

| Worker | Secret | Replacing it |
| --- | --- | --- |
| `textile-auth-production` | `OAUTH_ENCRYPTION_KEY` | Voids every relay token, client registration, and sign-in in progress. Every MCP client signs in again, and so does everyone on the dashboard, whose session holds such a token. |
| `textile-web-production` | `SESSION_KEY` | Signs everyone out of the site. MCP clients keep working. |
| `textile-auth-production` | `DISCORD_OAUTH_CLIENT_SECRET` | Discord issues a new one only by resetting it, which stops staging's sign-in too until staging's copies change. |
| `textile-auth-production` | `DISCORD_COMMUNITY_BOT_TOKEN` | The same, for adding people to the Textile server. |

Check each Worker holds what its config requires. This lists names, not values:

```sh
for app in packages/storage apps/bundler apps/broker apps/dispatch apps/auth apps/web; do
  echo "$app: $(cd "$app" && pnpm exec wrangler secret list --env production --format json | jq -c '[.[].name]')"
done
```

### 8. Allow the release

Note the versions live now, which [rolling back](#rolling-back) the first release needs:

```sh
for app in apps/auth apps/web; do (cd "$app" && pnpm exec wrangler deployments status --env production); done
```

Then check that `env.production.d1_databases` in `packages/storage/wrangler.jsonc` names step 6's
`database_id`, and change it in a pull request into `main` if not. That deploys nothing to production by
itself. The next release does: merge the release pull request as [Releasing](#releasing) describes, then
[check production](#checking-production).

`CLOUDFLARE_API_TOKEN` needs no new permission: CI already deploys the same six Workers to staging
with it. GitHub environment `production` needs its copy
([setting up the workflows](#setting-up-the-workflows)). Google Cloud needs nothing new either:
`textile-deployer`, namespace `textile`, and access to its secrets come from `terraform/textile-gcp`
in mia-cx/yggdrasil-spec.

Production's bot hosts have no bundling Worker to call, because central publishes every workflow
itself while `TOOLS_ON_WORKER` is `all`. Before setting it to `off` there, give the bundler a
hostname and bot hosts `BUNDLER_URL` and `BUNDLER_SECRET`, as staging has. Otherwise bot hosts bundle
in their own process.

## Checking production

After the release's `Deploy to GKE` job succeeds:

```sh
code() { curl -s -o /dev/null -w "%{http_code} $*\n" "$@"; }
code https://textile.cx/health/ready                                    # 200
code https://textile.cx/.well-known/oauth-protected-resource/mcp        # 200
code -X POST https://textile.cx/mcp                                     # 401
code https://textile.cx/workflows/1/none                                # 404
code https://activities.textile.cx/                                     # 404
# Access turns away anyone without a service token.
for host in storage dispatch bot-host-0 bot-host-1; do code "https://$host.textile.cx/"; done   # 403
gcloud container clusters get-credentials textile --project=textile-515510 --location=us-east1 --dns-endpoint
kubectl -n textile get pods   # two bot hosts and cloudflared, all ready
```

With their service tokens, each hostname answers, and asks for its own secret. These use `secret`
from [step 2](#2-prepare-a-shell):

```sh
with_token() { curl -s -o /dev/null -w '%{http_code}\n' -H "CF-Access-Client-Id: $(secret "$1-client-id")" \
  -H "CF-Access-Client-Secret: $(secret "$1-client-secret")" "${@:2}"; }
with_token storage-access -X POST https://storage.textile.cx/          # 401
with_token storage-access https://dispatch.textile.cx/runs             # 401
with_token central-access -X POST https://bot-host-0.textile.cx/mcp    # 401
with_token central-access -X POST https://bot-host-1.textile.cx/mcp    # 401
```

Then use it as a person would, with a test bot that isn't on staging
([why](#one-bot-one-environment)):

1. Run staging's [end to end check](#central-on-cloudflare) with `https://textile.cx` for
   `https://staging.textile.cx`, leaving out the two `CF-Access` headers.
2. Publish a workflow with a route and `database: true`, enable it, call its route, and read the run
   with `discord_workflow_logs`.
3. Send a message it listens for, and check that run too. This proves the way from bot hosts to the
   dispatch Worker.
4. Open `https://textile.cx/dashboard`, which should list the bot.

## One bot, one environment

Never use a bot's token on both staging and production. Each environment keeps its own leases, in its
own storage, so nothing in Textile notices the other. Discord allows two sessions for one shard, so
both stay connected:

- Each environment gets every event, so workflows enabled on both run twice. Both also answer each
  interaction, and Discord refuses the second answer.
- Joining voice from one environment takes the voice connection from the other.
- Both spend the bot's daily Identify limit. Each bot host reserves at most half of what is left, so
  this alone doesn't make Discord reset the token.

To move a bot, delete its workflows on staging and stop using its token there. It goes offline 24
hours after its last call.

## Inviting someone

Someone has access when central's allowlist names them, or when they joined by an invite link and
weren't removed. Everyone with access has a link for 5 people at `https://textile.cx/dashboard/invites`
(`INVITES_PER_PERSON` in `packages/storage/src/invites.ts`). Links of your own have a name and a limit,
and work until you turn them off, so make one per post or channel to see what brings people in.

From the root of a checkout of `main`, signed in to Google Cloud, choose production in a new shell:

```sh
PREFIX=textile; STORAGE_URL=https://storage.textile.cx; SITE_URL=https://textile.cx
```

Or staging:

```sh
PREFIX=textile-staging; STORAGE_URL=https://staging-storage.textile.cx; SITE_URL=https://staging.textile.cx
```

Then define this in the same shell. It prints no secret:

```sh
secret_of() { gcloud secrets versions access latest --secret "$PREFIX-$1" --project textile-515510; }
invites() {
  STORAGE_URL="$STORAGE_URL" SITE_URL="$SITE_URL" STORAGE_SECRET="$(secret_of storage-secret)" \
    STORAGE_ACCESS_CLIENT_ID="$(secret_of storage-access-client-id)" \
    STORAGE_ACCESS_CLIENT_SECRET="$(secret_of storage-access-client-secret)" \
    node packages/storage/scripts/invites.ts "$@"
}
```

- **Make a link:** `invites make "launch post" 50`, or `invites make "launch post" 50 2027-01-31` for
  one that works through that day, in UTC. It prints the link. Each name works once.
- **See what they did:** `invites` lists your links, with how many people joined through each, then
  everyone who joined: their Discord user ID, whose link they used, and when.
- **Turn a link off:** `invites stop "launch post"`. The people who joined through it stay.

### Removing someone

Run `invites remove <Discord user ID>`. If it says they are still on the allowlist, take them off that
too: put a version without their ID, as [below](#adding-someone-by-hand). Run it for someone who never
joined by invite as well, since it is what keeps an invite from letting them back in. It says when
someone never did, in case the ID is wrong.

Their next request is refused, their invite link stops working, and the sockets they have open end: a
connected agent's at its next message, a voice socket within a minute, or each a minute later when
the allowlist named them. The people they invited stay. A bot they brought online stays up until it
has been idle for 24 hours, or for as long as its workflows are enabled.

To undo it, run `invites restore <Discord user ID>`. Someone who had joined by invite has access again.
Anyone else gets none by it, but can join by invite again.

**Once, after the release that adds invites:** people taken off the allowlist before it can come back
by invite until they are removed here too. This lists the IDs that an older version of the allowlist
names and the newest doesn't:

```sh
listed() { gcloud secrets versions access "$1" --secret "$PREFIX-allowed-user-ids" --project textile-515510 </dev/null | tr -s ', ' '\n' | sort -u; }
comm -23 \
  <(gcloud secrets versions list "$PREFIX-allowed-user-ids" --project textile-515510 --filter=state=ENABLED --format='value(name.basename())' \
    | while read -r version; do listed "$version"; done | sort -u) \
  <(listed latest)
```

Run `invites remove` with those that should stay out.

### When a link spreads too far

A link's limit counts only the people who join through it. Each of them gets a link for 5 more, and so
does everyone those bring in, so a link for 5 people can let in 25 more, and then 125.

1. Turn it off with `invites stop "<name>"`. For a person's own link, ask them to replace it on the
   dashboard, or remove them.
2. Run `invites` to see who joined through it, and when.
3. Remove the people who shouldn't be in: `invites remove <ID> <ID> …`.
4. Removing someone leaves the people they invited. For each ID you removed, look for
   `invited by <ID>` in the list, remove those people where needed, and do the same for theirs.
5. Make a new link under another name, with a lower limit or an end date, and share that one.

### Adding someone by hand

Central checks the allowlist on every request, so a person gets in as soon as central's copy names
them. Secret Manager holds the copy you can read, so this adds the ID to that one and then puts the
result on central. Run it from the root of the checkout. It changes nothing unless every ID is well
formed, because one malformed ID stops central from starting, sign-in included:

```sh
printf 'Discord user ID: '; read -r id
list="$(gcloud secrets versions access latest --secret textile-allowed-user-ids --project textile-515510),$id"
if printf %s "$list" | grep -Eqx '[0-9]{17,21}(,[0-9]{17,21})*'; then
  printf %s "$list" | gcloud secrets versions add textile-allowed-user-ids --project textile-515510 --data-file=- \
    && printf %s "$list" | CLOUDFLARE_ACCOUNT_ID=492214885e7a580ccc1d141dfdb4dc5f \
      pnpm --dir apps/auth exec wrangler secret put DISCORD_OAUTH_ALLOWED_USER_IDS --env production
else echo 'Nothing changed: that is not a Discord user ID, or the current list could not be read.' >&2; fi
unset list id
```

Bot hosts need no restart: they read their copy only to check that one is set, and pick up the new
version the next time they start. Open voice and agent sockets are checked against central's list,
which its cron trigger writes to storage each minute.

Then tell the person to sign in at `https://textile.cx/login` and to connect their agent to
`https://textile.cx/mcp`. To take someone off the list, add a version without their ID and put it the
same way.

## Releasing

`main` is staging. Production ships when you merge the release pull request that Changesets keeps
open on `main`. The workflows are `.github/workflows/ci.yml` (images and staging),
`release.yml` (the release pull request and tags), and `deploy.yml` (production).

### Setting up the workflows

1. Create a Cloudflare API token in the dashboard under My Profile, API Tokens. Give it these
   permissions:
   - Account `492214885e7a580ccc1d141dfdb4dc5f`: Workers Scripts, Edit.
   - Account `492214885e7a580ccc1d141dfdb4dc5f`: D1, Edit.
   - Zone `textile.cx`: Workers Routes, Edit.
   - Zone `textile.cx`: Zone, Read. Wrangler lists zones to find central's routes'
     `zone_name`, so without it the deploy fails after the migrations have applied.
2. Create the GitHub environments `staging` and `production`, which only `main` can use, and save the
   token in both. For each, it prints `main`, then asks for the token and shows nothing as you paste:

   ```sh
   for name in staging production; do
     gh api -X PUT "repos/mia-cx/textile/environments/$name" --silent --input - \
       <<< '{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}'
     gh api "repos/mia-cx/textile/environments/$name/deployment-branch-policies" \
       -f name=main -f type=branch --jq '.name'
     gh secret set CLOUDFLARE_API_TOKEN --repo mia-cx/textile --env "$name"
   done
   ```

   Keep it nowhere else that this repository can read: not as a repository secret, nor as an
   organisation secret of any name that this repository has access to. Those reach every branch, and
   a job whose environment lacks the token would quietly use one of the same name. Both environments
   hold the same token, since any token that deploys Workers reaches every Worker on the account.
3. In Settings, Actions, General, Workflow permissions, check that "Allow GitHub Actions to create
   and approve pull requests" is on. The Release workflow opens the release pull request with
   `GITHUB_TOKEN`, which can't do that while this is off.
4. Keep `main` as the default branch, and protect it, since whatever is on `main` can use the token.
   This prints `active`:

   ```sh
   gh api repos/mia-cx/textile/rulesets --input - --jq '.enforcement' <<'EOF'
   {
     "name": "main",
     "target": "branch",
     "enforcement": "active",
     "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
     "bypass_actors": [],
     "rules": [
       { "type": "deletion" },
       { "type": "non_fast_forward" },
       {
         "type": "pull_request",
         "parameters": {
           "required_approving_review_count": 0,
           "dismiss_stale_reviews_on_push": false,
           "require_code_owner_review": false,
           "require_last_push_approval": false,
           "required_review_thread_resolution": false
         }
       },
       {
         "type": "required_status_checks",
         "parameters": {
           "strict_required_status_checks_policy": false,
           "required_status_checks": [{ "context": "Check", "integration_id": 15368 }]
         }
       }
     ]
   }
   EOF
   ```

   Every change to `main` is then a pull request whose `Check`, from GitHub Actions (app 15368), is
   green. No approval is needed, and nobody is exempt, so the owner's agent merges as before and the
   release pull request merges once its CI is approved and green. A pull request needn't be up to
   date with `main`: `main`'s own `Check` runs again before anything deploys. One whose newest commit
   says `[skip ci]` gets no `Check`, so it can't merge until another commit runs it. In an emergency,
   the owner sets the ruleset to Disabled under Settings, Rules, Rulesets.

The environments' secrets and the ruleset need a public repository, or a paid GitHub plan. Made
private on the free plan, the repository loses both, and its deploys stop for want of a token.

### Day to day

1. In a pull request into `main`, run `pnpm changeset` for each app the change ships
   ([`.changeset/README.md`](../.changeset/README.md)).
2. Merge it. CI checks what the change affects, publishes the images it changes as
   `ghcr.io/mia-cx/textile/<server, web or storage>:sha-<commit>`, and deploys the parts of
   [staging](#what-a-push-checks-and-deploys) it changes: Workers to Cloudflare and the server image
   to GKE. Each staging deploy ships `main`'s newest commit, so re-running an older CI run never
   moves staging back.
3. The Release workflow opens or updates `chore(release): version apps`, which bumps each app's
   version and writes its `CHANGELOG.md`. Only a run on `main`'s newest commit touches it. A
   re-run of an older Release run starts a fresh run on `main` instead.
4. To release, open that pull request and select Approve workflows to run on its pending CI run,
   then merge it after CI passes. GitHub holds CI for approval because Actions itself pushed the
   pull request.
5. The merge deploys. The deploy checks the code unless CI already passed that exact tree on the
   release pull request, and waits for CI to publish the release commit's server image. Only then
   does it change anything, in this order: storage's migrations and Worker, the bundling Worker,
   the broker, the dispatch Worker, the `textile-waitlist` migrations, central, the site, then the
   bot hosts on GKE, pinned to that image's digest. Each app version the release bumped gets a `<app>-v<version>`
   tag on its merge commit, such as `auth-v0.2.0`.

Releases deploy one at a time, checks included. Each deploy ships the newest release merge on
`main` at the moment it starts, so a run that started for an older release deploys the newer one.
The run's summary names the commit it deployed. Tagging then covers every release up to that
commit, including the ones a newer release deployed for.

If an automatic deploy fails, choose Re-run all jobs on the run's page. The re-run resolves the
newest release again, so it deploys whatever is newest by then, and checks it unless the release
pull request already passed that exact tree. Re-run all jobs even when only `Deploy to GKE` failed:
that job refuses to run without a fresh deploy of the Workers, because another release may have
shipped its own since. When only `Tag released apps` failed, re-run that job alone.

A deploy that stops partway leaves the Workers before the failed step on the new release and the rest
on the old one, so each release must work beside the one before it. Migrations only add, for the same
reason.

A server tag, `server-v<version>`, names the release commit, whose image is `sha-<commit>`. The tag
job tags the Workers first, then waits for CI to publish each server image, including those of
releases a newer one deployed for. A missing image fails only the server tag. CI builds every image
for a release commit, in that commit's own run, so if one failed, re-run that commit's CI run, then
re-run the tag job.

### Rolling back

Run the Release workflow by hand with `retry_release_commit` set to the full merge commit SHA of the
release you want. It deploys that commit as it is, Workers and bot hosts both, so naming an older
release rolls production back to it. This is the only way to deploy a release older than the newest.
Database migrations stay applied. Re-running a retry deploys the same pinned commit again, even if a
newer release has gone live since, so re-run one only while you still want that commit live.

Expect three things:

- Nothing changes for the first several minutes, because the run checks the release's code again.
- Storage goes back first. Until the bot hosts follow, about two minutes later, calls that only the
  newer release makes to storage fail.
- What the newer release stored stays, but the older one ignores it. It all counts again after the
  next release.

The releases up to `server-v0.2.1` (`f4d3287`) come from before storage migrations 0012 to 0017. Their
storage, central, and broker tests pass on the newer tables, and they open the tokens and secrets that
newer releases seal, unless a [vault key change](#changing-the-vault-key) is under way: finish it, or
go back to its step 1, before rolling back to one of them. On them:

| Stored since | On those releases |
| --- | --- |
| The bots an agent was given when it connected (0014) | Unused: the agent must send its bot's token with each request. One that connects meanwhile gets no bots, so it connects again after the next release. |
| Bots kept online from the dashboard (0013) | Go offline 24 hours after their last call, unless they have an enabled workflow. |
| Settings that workflows declare (0015) | `/servers` is gone. A workflow published meanwhile declares none until it is published again. |
| Clicks on a voice opt-out (0012), tries at reading a bot's team (0016), which bot host is storing a new token (0017) | Unused. Opt-outs still hold. A bot host that stops while it checks a new token loses it, so the person brings it again. |
| Changes that keep a bot online, let it go offline, or set or reset its settings | A bot's dashboard page fails while its recent changes list one. MCP keeps working. |

A release from before invite links (0022) lets in only the people on the allowlist. Everyone who joined
by invite is refused, and their sockets end, until the next release, which lets them in again. To keep
someone in meanwhile, [add them by hand](#adding-someone-by-hand).

Workflows run in the older runtime within minutes, so one that uses something newer, such as
`agents.deliver`, fails until the next release. The rate limits on webhooks, sign-ins, and new bot
tokens go too, because each is part of its Worker's config (`ratelimits` in `wrangler.jsonc`).

#### Before the first release

The first release, `4fb4164`, has no earlier one. Taking it back leaves sign-in and the waitlist, with
no bots, workflows, or Activities.

1. In a checkout of `main`, signed in as [step 2](#2-prepare-a-shell) describes, return central and the
   site to the versions noted in [step 8](#8-allow-the-release), then stop the bot hosts. Without the
   note, take each Worker's newest version from before 2026-12-29 20:02 UTC, under Deployments in the
   dashboard. Cloudflare may delete versions after 30 days, and then this procedure no longer works.

   ```sh
   export CLOUDFLARE_ACCOUNT_ID=492214885e7a580ccc1d141dfdb4dc5f
   (cd apps/auth && pnpm exec wrangler rollback <version ID> --env production)
   (cd apps/web && pnpm exec wrangler rollback <version ID> --env production)
   gcloud container clusters get-credentials textile --project=textile-515510 --location=us-east1 --dns-endpoint
   kubectl -n textile scale statefulset/textile-bot-host --replicas=0
   ```

   Wrangler lists the secrets that changed since that version. Confirm: the version brings its own
   copies back, so people invited since then lose access until the next release.
2. The dispatch Worker still runs workflows and serves Activities by itself. In the dashboard, open
   `textile-dispatch-production`, Settings, and remove:
   - the route `textile.cx/workflows/*`;
   - the custom domain `activities.textile.cx`, which also removes its DNS record;
   - the cron trigger `* * * * *`.

   Leave `dispatch.textile.cx`: Access lets in only the bot hosts, which are stopped.
3. Check it, with `code` from [Checking production](#checking-production):

   ```sh
   code https://textile.cx/.well-known/oauth-authorization-server   # 200
   code -X POST https://textile.cx/mcp                              # 404
   code https://activities.textile.cx/                              # 000: no such host
   kubectl -n textile get pods                                      # cloudflared only
   ```

[Adding someone by hand](#adding-someone-by-hand) fails until the next release, because Cloudflare
refuses to change a secret while a Worker's newest version isn't the live one.

To put everything back, merge the next release, or run the Release workflow with
`retry_release_commit` as above. The deploy sets the dispatch Worker's route, both custom domains, and
its cron trigger from `apps/dispatch/wrangler.jsonc`, and scales the bot hosts to two. Then
[check production](#checking-production): `activities.textile.cx` answers 404 again once its new DNS
record has spread.

## Publishing the CLI

The `textile` command is `@mia-cx/textile` on npm. It has its own version, in `apps/cli/package.json`,
and no part in a production release.

### The first version

npm takes a trusted publisher only for a package that exists, so the first version is published by hand.
On your own computer, in a clean checkout of `main`, sign in to npm as an owner of the `mia-cx` scope:

```sh
git switch main
git pull
npm login
```

Build and verify it. This installs the package in an empty folder and runs a new bot with it, against a
made-up relay:

```sh
npx pnpm install --frozen-lockfile
npx pnpm cli:verify
```

Publish the tarball it verified:

```sh
npm publish ./apps/cli/dist/npm/mia-cx-textile-0.1.0.tgz
```

Then check it:

```sh
npm install -g @mia-cx/textile
textile --version
```

### Letting GitHub publish the rest

On npmjs.com, open `@mia-cx/textile`, Settings, Trusted publishing, and choose GitHub Actions:

| Field | Value |
| --- | --- |
| Organization or user | `mia-cx` |
| Repository | `textile` |
| Workflow filename | `npm-publish-cli.yml` |
| Environment name | Leave it empty |
| Allowed actions | Allow `npm publish`; without it, npm only stages a version for you to approve |

Under Publishing access, choose to require two-factor authentication and disallow tokens: trusted
publishing works without one.

### A later version

1. Bump `version` in `apps/cli/package.json` in a pull request, and merge it.
2. Tag that commit on `main`, with the same version:

   ```sh
   git switch main
   git pull
   git tag cli-v0.1.1
   git push origin cli-v0.1.1
   ```

`.github/workflows/npm-publish-cli.yml` checks the code, verifies the package, and publishes it. npm
never takes the same version twice, so fix a bad one with a new one.

## Sealing revisions

Publishing seals what a revision is and may do, and the dispatch Worker runs only what the seal says
(`apps/docs/research/revision-seals.md` says how). Revisions published before that have no seal. They
run until `SEALED_REVISIONS_ONLY` is `on` in `apps/dispatch/wrangler.jsonc`, so seal them first. Do it
on staging, then on production, once each runs a release with this section in it.

1. From the root of a checkout of that commit, after `pnpm install --frozen-lockfile && pnpm build`,
   signed in to Google Cloud, choose staging in a new shell:

   ```sh
   PREFIX=textile-staging; STORAGE_URL=https://staging-storage.textile.cx
   ```

   Or production:

   ```sh
   PREFIX=textile; STORAGE_URL=https://storage.textile.cx
   ```

   Then define this in the same shell. It prints no secret:

   ```sh
   secret_of() { gcloud secrets versions access latest --secret "$PREFIX-$1" --project textile-515510; }
   seal_revisions() {
     secret_of token-vault-key | STORAGE_URL="$STORAGE_URL" STORAGE_SECRET="$(secret_of storage-secret)" \
       STORAGE_ACCESS_CLIENT_ID="$(secret_of storage-access-client-id)" \
       STORAGE_ACCESS_CLIENT_SECRET="$(secret_of storage-access-client-secret)" \
       node packages/bot-host/scripts/seal-revisions.ts "$@"
   }
   ```

2. Run `seal_revisions`. It lists every revision without a seal, with who published it and what it may
   do, and changes nothing.
3. Check the list with whoever published each. Sealing vouches for a revision as it is stored now,
   and the list can't show whether its code is what they wrote. Where that matters, publish the
   workflow again from its source and enable it, which seals the new revision. Delete a workflow
   nobody knows.
4. Run `seal_revisions --seal <fingerprint>`, with the fingerprint the last list ended with. It seals
   those revisions, or none if any has changed since. `seal_revisions` then lists none.
5. In a pull request, set `SEALED_REVISIONS_ONLY` to `on` for that environment. From that deploy, a
   revision without a seal doesn't run, and its runs say to publish the workflow again.

**Way back:** set it to `off`. After a [roll back](#rolling-back) to a release without this section,
revisions published on that release have no seal: do steps 2 to 4 again once the newer release is back.

## Changing the vault key

Change `TOKEN_VAULT_KEY` when it may have leaked. Bots stay online throughout. Each restart moves its
host's bots to the other for a few seconds, as a release does. Do all of it on staging first.

`TOKEN_VAULT_KEY` can hold several keys with commas between. The first seals, and all of them open.
The broker's two keys are derived from it in the same order. The change takes three steps, and at any
moment some processes may still be one step behind the others:

| Step | `TOKEN_VAULT_KEY` | Safe beside the step before, because |
| --- | --- | --- |
| Now | `old` | |
| 1 | `old,new` | everything still seals under `old`, which all of them open |
| 2 | `new,old` | all of them already open `new` |
| 3 | `new` | nothing seals under `old` or is stored under it |

**Never skip step 1, or start a step before the last one's checks pass.** A pod that restarts for any
reason reads the secret's newest version, so each step begins when its version is saved. A bot host
that can't open an online bot's token stops as it starts. That halts the rollout and leaves every bot
to the other host, but a host already running keeps its share, and can bring no other bot online.

### Before you start

Both bot hosts and the broker must run a release with this section in it. From the root of a checkout
of that commit, after `pnpm install --frozen-lockfile && pnpm build`, signed in to Google Cloud and
Cloudflare as in [step 2](#2-prepare-a-shell), choose staging in a new shell:

```sh
ENVIRONMENT=staging; SECRET=textile-staging-token-vault-key; NAMESPACE=textile-staging; DATABASE=textile-storage-staging
```

Or production:

```sh
ENVIRONMENT=production; SECRET=textile-token-vault-key; NAMESPACE=textile; DATABASE=textile-storage
```

Then define these in the same shell and keep it open. None prints a key:

```sh
export CLOUDFLARE_ACCOUNT_ID=492214885e7a580ccc1d141dfdb4dc5f
gcloud container clusters get-credentials textile --project=textile-515510 --location=us-east1 --dns-endpoint

vault_key() { gcloud secrets versions access "${1:-latest}" --secret "$SECRET" --project textile-515510; }
# Saves the keys on stdin as the secret's newest version, unless one is missing or malformed.
save_vault_key() {
  value="$(cat)"
  if ! printf %s "$value" | node packages/bot-host/scripts/broker-key.ts BOT_TOKEN_KEY >/dev/null 2>&1; then
    echo 'Not a list of vault keys; nothing saved.' >&2; return 1
  fi
  printf %s "$value" | gcloud secrets versions add "$SECRET" --project textile-515510 --data-file=-
}
put_broker_keys() {
  for key in BOT_TOKEN_KEY WORKFLOW_SECRET_KEY; do
    value="$(vault_key | node packages/bot-host/scripts/broker-key.ts "$key")" || return 1
    printf %s "$value" | (cd apps/broker && pnpm exec wrangler secret put "$key" --env "$ENVIRONMENT") || return 1
  done
  unset value
}
restart_hosts() {
  kubectl -n "$NAMESPACE" rollout restart statefulset/textile-bot-host \
    && kubectl -n "$NAMESPACE" rollout status statefulset/textile-bot-host --timeout=15m
}
host_logs() { for n in 0 1; do kubectl -n "$NAMESPACE" logs "textile-bot-host-$n" | grep -E 'vault key|stored tokens and secrets'; done; }
# How many tokens and secrets are stored under each key, by the ID their envelopes end with. Sealed
# revisions and trusted repositories are under the secrets' key, and count as secrets.
keys_in_use() {
  (cd packages/storage && pnpm exec wrangler d1 execute "$DATABASE" --remote --env "$ENVIRONMENT" --command "
    SELECT kind, CASE WHEN length(sealed) - length(replace(sealed, '.', '')) = 4
      THEN substr(sealed, -8) ELSE 'names no key' END AS key, count(*) AS stored
    FROM (SELECT 'token' AS kind, sealed_token AS sealed FROM bots
          UNION ALL SELECT 'secret', sealed_value FROM workflow_secrets
          UNION ALL SELECT 'secret', seal FROM workflow_revisions WHERE seal IS NOT NULL
          UNION ALL SELECT 'secret', seal FROM trusted_repositories)
    GROUP BY 1, 2")
}
```

Then check the starting point:

```sh
vault_key | awk -F, '{ print NF }'   # 1: one key
keys_in_use                          # one key for tokens and one for secrets, neither "names no key"
```

If any names no key, run `restart_hosts`, which seals those again, and look again.

### Step 1: everything opens the new key

```sh
{ vault_key | awk -F, 'NF == 1 { printf "%s,", $1; ok = 1 } END { exit !ok }' \
    && openssl rand -base64 32 | tr -d '\n'; } | save_vault_key
put_broker_keys
restart_hosts
```

Check, then save the new key in the password manager beside the old one:

```sh
host_logs   # both hosts: "TOKEN_VAULT_KEY holds 2 vault key(s)"
```

Wait two minutes for the broker's running objects to take the new secrets. Then open the dashboard: a
bot listed by its name shows that the broker still opens its token.

**Way back:** `vault_key | awk -F, 'NF == 2 { printf "%s", $1 }' | save_vault_key`, `put_broker_keys`,
`restart_hosts`. Nothing is stored under the new key yet. After coming back here from step 2, run
`keys_in_use` first: it must show one key for tokens and one for secrets.

### Step 2: everything seals under the new key

The broker goes first, so by the time the last bot host starts, nothing seals under the old key. Each
host seals every stored token and secret again as it starts:

```sh
vault_key | awk -F, 'NF == 2 { printf "%s,%s", $2, $1 }' | save_vault_key
put_broker_keys
restart_hosts
```

It is safe to drop the old key only when both of these hold:

```sh
host_logs     # both hosts: "Every token is under key <ID>, and every secret under key <ID>", with the same IDs
keys_in_use   # one key for tokens and one for secrets, with those IDs
```

If another key still shows, or a host says some are "still not under keys", run `restart_hosts` and look
again. If one stays, the host's log names the bot, and its token has to be brought again on the
dashboard, or its secret set again. If it names a workflow's revision, publish that workflow again. If
it names a trusted repository, someone who manages the bot adds it again on the bot's Deploys tab.
Leave step 3 until none does.

**Way back:** the same three commands swap the keys again, and the hosts seal everything under the old
one. Don't [roll back](#rolling-back) to a release without this section while on this step: it reads
only the first key. Come back to step 1 first.

### Step 3: the old key goes

```sh
vault_key | awk -F, 'NF == 2 { printf "%s", $1 }' | save_vault_key
put_broker_keys
restart_hosts
host_logs   # both hosts: "TOKEN_VAULT_KEY holds 1 vault key(s)"
```

Check that the bots are online on the dashboard. A bot whose Gateway session was last saved under the
old key starts a new one, and misses the events of those few seconds.

**Way back:** save the version before this one again, then `put_broker_keys` and `restart_hosts`:

```sh
gcloud secrets versions list "$SECRET" --project textile-515510 --limit 3   # newest first
vault_key <the second one's number> | save_vault_key
```

### Afterwards

Destroy every version of the secret but the newest, which ends the way back:

```sh
gcloud secrets versions destroy <number> --secret "$SECRET" --project textile-515510
```

Keep the old key in the password manager for 30 days: D1's Time Travel can restore the database as it
was up to then, with everything under the old key. Before restoring one, save `new,old` as the secret
again, then run `put_broker_keys` and `restart_hosts`; after it, `restart_hosts` once more.

A new key protects what is stored from now on. If someone may have both the old key and a copy of the
database, they can open the tokens in that copy, so reset those bots' tokens in the Discord Developer
Portal too.

## Staging

Staging runs `main` at `https://staging.textile.cx`, behind Cloudflare Access, as
[the operating guide](../apps/docs/content/operating.md#bot-hosts-on-gke-central-on-cloudflare)
describes.

| What | Value |
| --- | --- |
| GKE cluster | `textile`, Autopilot, project `textile-515510`, region `us-east1`, namespace `textile-staging` |
| Manifests | `deploy/staging/`: two bot hosts and cloudflared, from `deploy/base/`, which production shares |
| Pod service account | `textile-bot-host`, as `textile-staging-bot-host@textile-515510.iam.gserviceaccount.com` |
| Secrets | Secret Manager, `projects/textile-515510/secrets/textile-staging-*` |
| Central | `textile-auth-staging` (`apps/auth`, `env.staging`), on routes for central's paths |
| Tunnel | `textile-staging`, remotely managed, to each bot host at its own hostname ([Central on Cloudflare](#central-on-cloudflare)) |
| Site Worker | `textile-web-staging` (`apps/web`, `env.staging`) on route `staging.textile.cx/*` |
| Storage Worker | `textile-storage-staging` (`packages/storage`, `env.staging`) at `https://staging-storage.textile.cx`, D1 `textile-storage-staging` |
| CI deployer | `textile-staging-deployer@textile-515510.iam.gserviceaccount.com`, through Workload Identity Federation provider `projects/248969293116/locations/global/workloadIdentityPools/github/providers/textile` |

Each part of staging has a `staging-*` job in `ci.yml`. They run one at a time per part, and each
ships `main`'s newest commit: `staging-storage` applies the storage migrations and deploys that
Worker, `staging-web` builds and deploys the site, and `staging-gke` applies `deploy/staging` with the
commit's server image digest and waits for the rollouts. The deployer can only be assumed from
`ci.yml` on `main`, and edits only `textile-staging`.

### What a push checks and deploys

`.github/scripts/affected.mjs` works out which packages a change affects: those it touches, and those
that depend on them through `package.json` or the script's `undeclared` list, such as the docs that
the site is built with. A release, a version tag, the lockfile, root config, `.github/`, `docker/`, and
any path the script doesn't know count as everything.

- `Check` tests what is affected since the last commit on `main` whose `Check` passed, or on a pull
  request, since its base. Its first step prints the packages, or the file that made it everything.
- Each `staging-*` job compares `main`'s newest commit with the one it last deployed, so a change that
  failed to deploy goes out with the next push, whatever that push touches. A job with nothing new
  succeeds without deploying, and says so in a notice.
- The commits come from GitHub deployments, one environment per job, such as `staging-web`.
  Environments `staging` and `production` only hold the deploy token. This prints what staging runs:

  ```sh
  for part in storage bundler web broker workflows central gke; do
    gh api "repos/mia-cx/textile/deployments?environment=staging-$part&per_page=1" \
      --jq '.[] | [.environment, .sha, .created_at] | @tsv'
  done
  ```

CI can't see a change made to staging by hand, such as a `wrangler deploy` from a branch. To deploy a
part again, withdraw its record, then choose Re-run all jobs on `main`'s newest CI run:

```sh
part=staging-web
id="$(gh api "repos/mia-cx/textile/deployments?environment=$part&per_page=1" --jq '.[0].id')"
gh api "repos/mia-cx/textile/deployments/$id/statuses" -f state=inactive
```

If Google Cloud is ever unavailable, the same workloads run on any Kubernetes cluster with two
Kubernetes Secrets in place of Secret Manager. Commit `6e8e1ad` (#248) has the overlay and the steps.

Central's paths, `/mcp`, `/voice*`, `/agents/*`, `/register`, `/authorize*`, `/token`,
`/auth/discord/*`, `/.well-known/*`, `/workflows/*` and `/health/*`, have Worker routes to `textile-auth-staging`,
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

`staging-broker` and `staging-workflows` in `ci.yml` deploy them when a push to `main`
[changes them](#what-a-push-checks-and-deploys), but `staging-workflows` only while the repository
variable `WORKFLOW_DISPATCH` is `on`. Until the owner points the route at the dispatch
Worker (step 6), route requests still reach bot hosts through the Tunnel. Do these once, in order:

1. Create an account API token (Manage Account, Account API Tokens) with the role **Workers
   Namespace Editor**, scoped to Specified Namespaces: `textile-staging`. It uploads and deletes
   user Workers in that namespace, and can bind any D1 on the account to them.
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

The namespace token reaches past its namespace. On 11 December 2026, Cloudflare accepted an upload
with staging's token of a user Worker bound to D1 `textile-storage-staging`. Whoever holds the token
can read and write any D1 database on this account through a Worker they upload.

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

### Central on Cloudflare

Central is the auth server Worker, as [the design](../apps/docs/research/central-on-workers.md)
describes. On staging it is `textile-auth-staging` (`apps/auth`, `env.staging`): it serves
sign-in, `/mcp`, `/voice`, `/workflows/*`, and `/health/*` on `staging.textile.cx`, and reaches
each bot host through the Tunnel at a hostname of its own:

| Bot host | Tunnel hostname | Service |
| --- | --- | --- |
| `textile-bot-host-0` | `staging-bot-host-0.textile.cx` | `http://textile-bot-host-0.textile-bot-host.textile-staging.svc.cluster.local:3000` |
| `textile-bot-host-1` | `staging-bot-host-1.textile.cx` | `http://textile-bot-host-1.textile-bot-host.textile-staging.svc.cluster.local:3000` |

`staging-central` in `ci.yml` deploys it when a push to `main`
[changes it](#what-a-push-checks-and-deploys), while the repository variable `CENTRAL_WORKER` is `on`,
which it is. Its routes on `staging.textile.cx` are pointed at it by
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
`/agents/*`, `/register`, `/authorize*`, `/token`, `/auth/discord/*`, `/.well-known/*`, `/health/*`, and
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
| `all` | every message: Discord calls through the broker's `Bot` object for each bot, scripts and workflows through the bundling and dispatch Workers | the voice tools' calls, and voice sockets |

With `off`, an agent needs its bot's token on every request: only `all` lets it act as the bots chosen
at sign-in.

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
host's logs show none of them. Setting it to `off` sends every message to bot hosts again.

## The old relay on olympus

Public routing and Athena's forwarding units live in `mia-cx/yggdrasil-spec`.
The public IngressRoute targets the native `discord-mcp-relay` Service.
Read `DIRECTION.md` before changing deployment targets. The old Athena PAT/OIDC
stack and its data remain intact but receive no public traffic. Preserve that
data independently; restoring its route needs an explicit recovery decision.
