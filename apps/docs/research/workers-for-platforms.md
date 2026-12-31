---
title: Workflows on Workers for Platforms
description: How published workflows, scripts, and their Discord calls move from self-hosted workerd on bot hosts to user Workers in a dispatch namespace, with a broker per bot.
---

Today every workflow run, script, and publish probe starts a workerd process on a bot host
(`packages/isolate/src/isolate-host.ts`), and its Discord calls go through a broker in that host's
memory (`packages/isolate/src/broker.ts`). DIRECTION moves agent code to Workers for Platforms, so
bot hosts keep only Gateway sockets and voice (#149, epic #159). This note decides how. It covers
staging first; production repeats it with namespace `textile`.

Cloudflare's docs cited here:

- [Dynamic dispatch](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/get-started/dynamic-dispatch/)
- [Outbound Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/)
- [Custom limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/custom-limits/)
- [Bindings for user Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/bindings/)
- [Tags](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/tags/)
- [Limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/limits/)
- [Workers for Platforms roles](https://developers.cloudflare.com/workers/authorization/workers-for-platforms/)

## The shape

Three Workers, plus the storage Worker that exists today:

- **Dispatch Worker** (`apps/dispatch`, `textile-dispatch-staging`). It receives events from bot
  hosts, inbound workflow routes, and a cron trigger for schedules. It uploads revisions to the
  namespace, runs the right user Worker, and records the run in storage. It binds the dispatch
  namespace with the broker as its outbound Worker, the broker's `Bot` objects for route
  admission, and storage through a service binding.
- **User Workers**, one per enabled revision, in namespace `textile-staging`. Each one is exactly
  the modules a workerd process loads today: `entry.js`, the shimmed `discord.js`, `textile`, and
  the revision's bundle as `script.js`.
- **Broker** (`apps/broker`, `textile-broker-staging`). The outbound Worker holds every `fetch()`
  a user Worker makes. It also defines the `Bot` Durable Object, one per bot, which holds the
  bot's token and REST rate limiter and checks grants.

Bot hosts keep the Gateway, ordering, and voice. They send events to the dispatch Worker and run
no user code.

## Publishing a revision as a user Worker

**Name.** `wf-<workflow ID without dashes>-<revision>-<runtime version>`, such as
`wf-3f2a…c9-7-1a2b3c4d5e`, at most 53 characters. The runtime version is the first ten hex
digits of the SHA-256 of the runtime modules the dispatch Worker uploads, so a release that
changes the runtime uploads each enabled revision afresh under a new name. Each user Worker
carries the tag `runtime-<runtime version>`. Every
minute, the cron trigger lists the namespace's Workers with the current one
(`GET …/scripts?tags=runtime-<version>:yes`) and uploads up to 25 enabled revisions missing from
that list. A release is rolled out ahead of runs, so an interaction doesn't wait out an upload
past its 2-second start window. A run that still finds no Worker uploads it first, as before.
Revisions are immutable, so a user Worker is never overwritten. Enabling another revision
uploads its Worker, then moves the pointer in storage. User Workers have no gradual deployments: "every change goes live to all
traffic at once" ([Limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/limits/)).
A name that never changes its code makes that harmless.

**Retiring.** Disabling or deleting a workflow deletes its user Workers at once, by its tag
(`DELETE …/scripts?tags=workflow-<id>:yes`), unless storage lists it as running again. Enabling
another revision marks the replaced revision's Worker for deletion instead: it replaces the
Worker's tags (`PUT …/scripts/<name>/tags`) with its own plus `retired-<minute>`, the minute it
was replaced. Every minute, the cron trigger deletes the Workers tagged with the minute that ended
five minutes earlier (`RETIRE_GRACE_MS`), so runs in flight finish first. Enabling the revision
again uploads its Worker anew, with its tags but not `retired-`. A failed deletion, or a minute
the cron trigger misses, is left to the sweep. Neither ever fails the agent's call; the bot host
logs a failure.

**Sweep.** The namespace holds only the user Workers of enabled revisions under the current
runtime, and replaced ones for their grace period. Once an hour, the cron trigger lists every Worker in the namespace
(`GET …/scripts`, one page: the API takes no pagination) and deletes each `wf-` Worker that no
enabled revision is named by: a deleted or disabled workflow's, an earlier revision's, and every
one from an earlier runtime. A Worker whose `modified_on` falls within the last hour stays, so a
sweep never races an upload in flight. The sweep reads the enabled revisions after the listing,
just before it deletes, so a revision enabled while the listing ran keeps its Worker. One enabled
in the moment between that read and a deletion can still lose its Worker, and its next run or
the next minute's rollout uploads it again. One sweep deletes at most 25 Workers, so the backlog
a runtime change leaves drains over the following hours. Each hour's batch starts where the
previous hour's ended, so Workers whose deletion keeps failing never take every slot; a failed
deletion is logged and retried on a later sweep. It is the backstop for retiring, which deletes
most unused Workers within minutes. Enabling a disabled workflow again uploads its Worker first. The listing returns each entry flat, with `id`, `tags`, `created_on`, and `modified_on` at
the top, though the API reference nests them under `script`; the dispatch Worker reads either.

**Tags.** `bot-<bot ID>`, `workflow-<workflow ID>`, and `runtime-<runtime version>`, plus `retired-<minute>` once replaced, four of the eight a script may carry
([Tags](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/tags/)).

**Upload.** `PUT /accounts/{account}/workers/dispatch/namespaces/textile-staging/scripts/{name}`,
multipart, with `metadata` naming `main_module: "entry.js"`, `compatibility_date`,
`compatibility_flags: ["nodejs_compat"]`, `tags`, and `bindings`
([Bindings for user Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/bindings/)).
ES modules go up as `application/javascript+module`, and CommonJS modules as
`application/javascript`, the types wrangler uses for the same module kinds. The runtime modules
come from `withRuntime` in `packages/isolate/src/bundle.ts`, built once when the dispatch Worker
builds and shipped inside it, since a Worker can't run esbuild.

**Who uploads.** The dispatch Worker, with a namespace-scoped API token held as its secret. Bot
hosts never hold it. A token with the **Workers Namespace Editor** role, scoped to Specified
Namespaces, "can upload new Workers to the namespace and delete existing ones", and reaches no
other Worker ([Workers for Platforms roles](https://developers.cloudflare.com/workers/authorization/workers-for-platforms/)).
So a leaked token can rewrite user code in that one namespace. It cannot redeploy the dispatch
Worker, the broker, or storage.

Uploading code can still reach data, though: an upload names its own bindings, and bindings bypass
the outbound Worker. Whoever holds the token, or can deploy the dispatch Worker, could try to
upload a user Worker bound to storage's D1. That is the trust boundary, and it is stated rather
than assumed away. It is real, too: on 11 December 2026, Cloudflare accepted an upload to
`textile-staging`, made with staging's namespace token, of a user Worker bound to D1
`textile-storage-staging`, which is outside the namespace. So the token's scope limits which user
Workers it can write, not which databases those Workers can bind. `CLOUDFLARE_D1_TOKEN`, on the same
dispatch Worker, reaches every D1 on the account directly, since D1 Edit is granted per account. In
an account that staging and production share, either of staging's tokens reaches production's
databases. Bot tokens and workflow secrets are sealed there.

The owner accepts that: production and staging share the account, and staging's two tokens are guarded
as production's own.

**When.** On enable, the host asks the dispatch Worker to deploy the revision (`POST /deploy` with
its bot, workflow ID, name, and number) and waits for it, before storage points at it. So an
enable that can't upload fails while the agent is still there to see it, with Cloudflare's
reason, and the revision that ran before keeps running; a rollback to an earlier revision takes
the same path. The dispatch Worker uploads any stored revision of the bot's workflow, enabled or
not, and answers a failed upload with 502 and why. An upload alone runs nothing: runs take only
the revision storage lists as enabled. The dispatch Worker also deploys lazily. When `get()` throws "Worker not found"
([Dynamic dispatch](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/get-started/dynamic-dispatch/)),
it reads the bundle from storage, uploads it, and retries once. So revisions enabled before the
switch need no backfill, and a namespace that was emptied heals itself. A run deploys only the
revision storage lists as its workflow's enabled one, so a stale request can't bring a disabled
revision back.

**Bindings.** None at first. The per-workflow KV store stays in storage's D1, reached through the
broker as today (`kv.textile.internal`). It is strongly consistent, which the docs rely on: a
second click reads the balance the first click wrote. Workers KV is eventually consistent, and
would need a namespace per workflow. Bindings bypass the outbound Worker
([Outbound Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/)),
so a user Worker gets only bindings scoped to its own bot: the bot's D1 (#142),
`{ "type": "d1", "name": "DB", "id": "<the bot's database>" }`, for a revision published with
`database: true`, and its own Discord Activity's files as static assets, `ASSETS`, for a revision
that carries them ([Discord Activities](discord-activities.md)). Before uploading such a revision, the dispatch Worker reads the bot's database
ID from storage (`bot_databases`), or creates the database through D1's API as
`<namespace>-bot-<bot ID>` in `enam` and records it. Cloudflare refuses a second database of one
name and storage keeps the ID recorded first, so concurrent uploads end on one database. Whether
a revision declares it never changes, and the database exists before its first upload, so no
revision is redeployed for it.

Agents query it with `discord_database_query`. The bot host posts the SQL to the dispatch
Worker's `/database`, for the bot the agent's token belongs to, and the dispatch Worker runs it
through D1's API, since it holds no binding of its own to any bot's database. A read runs at
once. A write first gets a one-use preview token from the bot's `Bot` object, kept in memory as
the bot's route slots are, and runs only when the same SQL and parameters come back with it.

**Probes and scripts.** A publish probe and `discord_script_run` also run agent code, so they
leave bot hosts too. The dispatch Worker uploads them as `probe-<sha256 of the modules>` and
`script-<sha256>`, tagged `ephemeral`, runs them once, and deletes them. A cleanup on the cron
trigger deletes any `ephemeral` Worker a crash left behind. That costs one upload per publish and
per script, under the API's 1,200 calls per five minutes
([Limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/limits/)).
Dynamic Workers would load code without an upload, but they are in open beta, so they wait.

## The dispatch Worker

**From bot hosts.** `POST https://staging-dispatch.textile.cx/runs`, behind Cloudflare Access with
the service token bot hosts already send to storage, plus `Authorization: Bearer
<DISPATCH_SECRET>`, as storage checks `STORAGE_SECRET`. The body names the bot, the workflow
revision, the run's input (`event`, `tick`, `request`, or `probe`, as `entry.js` reads it today),
the bot's user, and `receivedAt`. The response comes back when the run ends, with its outcome.

**Identity comes from storage.** The dispatch Worker trusts the host's request for what happened,
not for what may run. Before it deploys or runs anything, it reads the bot's enabled revisions
from storage and checks that the named revision is the workflow's enabled one and belongs to
that bot. Otherwise it records nothing and answers 409. The run's grants, and the user Worker's
name, come from that stored revision, never from the request. Routes and ticks start on Cloudflare
and look up the same way.

**Ordering stays on the host.** The host already keeps one run in flight per workflow and line:
per guild, per DM channel, and per interaction line (`queueOf` in
`packages/isolate/src/workflows.ts`). It awaits each `POST` before sending the next in that line,
so the dispatch Worker needs no ordering of its own. The host also keeps filtering events by each
revision's intents (`visibleTo`), since it already knows the enabled revisions.

**Interactions.** A click or command keeps its urgent path on the host and its two-second
admission (`INTERACTION_ADMISSION_MS`). The dispatch Worker refuses one that arrives past it as
`skipped`, so a slow hop can't make a late answer. The three seconds now cover the host, the hop
from `us-east1` to Cloudflare, the user Worker's start, and the answer. The bundle carries
discord.js, so the start is the risk. It gets measured on staging before production. If it is
too slow, the fix is a smaller runtime, not a warm pool.

**Limits.** Each run gets `limits: { cpuMs, subRequests }` from `get()`. Past either, "the user
Worker will immediately throw an exception"
([Custom limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/custom-limits/)),
recorded as `crashed`. The wall-clock limits stay: 30 seconds for an event or tick and 10 for a
route, enforced by aborting the user Worker's `fetch`, recorded as `timed_out`.

**Cron.** A `* * * * *` cron trigger replaces the scheduler on bot hosts. Each minute it reads
`scheduledWorkflows()` and moves each workflow's cursor with `advanceScheduleCursor`, a
compare-and-set, and fires the ticks between (`dueTicks` in `packages/isolate/src/schedules.ts`).
Only one caller wins a cursor, so a tick still runs at most once, with no schedule lock, even if
a cron fires twice. Ticks no longer wait for the bot's Gateway connection, since they never
needed it.

**Inbound routes.** The Worker route `staging.textile.cx/workflows/*` moves from the Tunnel to the
dispatch Worker, and Access keeps bypassing it. The dispatch Worker finds the bot's enabled
revision with a route, runs it, and answers. It applies the same body, response, and header
rules as today (`ROUTE_BODY_LIMIT_BYTES`, `answer`). "Offline" no longer applies, since a route
runs without the Gateway. The per-bot cap of eight requests waiting or running stays a
concurrency cap, held by the bot's `Bot` object: the dispatch Worker takes a slot before the run
and gives it back after, and a request that finds none answers 503 as today. A
[rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
can't replace it: it counts requests per period, "per Cloudflare location", and approximately, so
bursts across locations would run many more than eight at once.

**Outcomes and logs.** The user Worker answers with the same JSON `entry.js` returns today, and the
dispatch Worker checks its shape just as `parseOutcome` does. It records the run with
`recordWorkflowRun` through the storage binding, in `ctx.waitUntil`, so a caller who hangs up
doesn't lose the record. Logs are cut and stored as today. Redaction keeps covering the
interaction token. The bot token never enters the run, so it never needs redacting.

**Telemetry.** Interaction replies carry the interaction token in their URL, and every one passes
through the outbound Worker, so invocation logs and traces could keep a live credential beside the
run record. The broker turns observability off (`"observability": { "enabled": false }`) and logs
only reasons, never URLs, as `onDenied` does today. User Workers upload with no observability or
Tail Worker. The dispatch Worker's own requests carry the token only in bodies. Step 3 checks this
on staging: answer one interaction, then search Workers Logs and the dashboard's invocation list for
its token.

## The broker

**Outbound Worker.** The dispatch namespace binding names the broker as its outbound Worker, with
the parameter `run`. Each `get()` passes the run's bot ID, workflow ID, grants, and interaction
in `outbound: { run }`, so the broker reads them as `env.run`
([Outbound Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/)).
User code can't change them. The outbound Worker sees every global `fetch()`, and `connect()` is
blocked, so raw sockets can't get around it. It routes by host, as `makeBroker` does today:

- `discord.com/api/v10/…` goes to the bot's `Bot` Durable Object.
- `kv.textile.internal` goes to storage, for `env.run`'s workflow, never one the request names.
- `gateway.textile.internal` (presence) becomes `setBotPresence` in storage. Storage already
  pushes it to the bot's hosts.
- Anything else must be a granted host (`checkHost`), and not an IP literal or a hostname under
  `textile.cx`. Workers reach no private network unless given a VPC binding, and user Workers get
  none. So the address checks in `egress.ts`, which defend a host on a private network, retire.

**`Bot` Durable Object.** One per bot, `idFromName(botId)`, with location hint `enam` beside
storage and Discord. It matches each call to a catalog operation (`matchOperation`) and checks
the run's grants (`checkOperation`). Then it sends the call with the bot's token through one
`@discordjs/rest` `REST` client, whose in-memory buckets become the bot's single rate limiter
because the object is a singleton. Interaction replies go out without the token, as today. It
answers in Discord's error shape (`failureFor`), so discord.js in the run raises its usual
errors. The grant checks live here, beside the token. The object's fetch handler serves the
outbound Worker only and fails closed: a call without grants is refused. MCP tool calls, which
act for the bot's holder with no grants, arrive later (#152) through a separate RPC method that
only central's binding calls, so no path from user code reaches the ungranted one.

Until central moves to Cloudflare (#152), MCP tool calls still use the bot host's REST client. A
bot then has two limiters, the host's and the broker's. Both obey Discord's 429s, so the overlap
costs retries, not bans, and it ends with #152.

## Token custody

Today the token is sealed with `TOKEN_VAULT_KEY` (AES-256-GCM, the bot ID as authenticated data;
`packages/bot-host/src/vault.ts`) and stored in storage's D1. Only bot hosts hold the key, so
Cloudflare stores only ciphertext.

**Decision.** Tokens and Gateway sessions get separate keys, and the broker holds only the token
key. Bot hosts derive both from `TOKEN_VAULT_KEY` with HKDF, as `createHandoff` already derives
its key: `textile bot token` and `textile gateway session`. Tokens seal as `v2` envelopes under
the token key, and sessions under the session key. Hosts still open `v1` envelopes under the raw
key, and re-seal each `v1` token they open. A bot that workflows hold is online, so every token
the broker needs is opened, and re-sealed, within one reconcile pass. The broker gets only the
derived token key, as the Worker secret `BOT_TOKEN_KEY`, so it can open tokens but never resume
a session.

On its first call, a `Bot` object reads the sealed token through the storage binding and opens it
with WebCrypto (the envelope is GCM's IV, tag, and ciphertext, so `crypto.subtle` opens what
`node:crypto` sealed). It keeps the plaintext in memory only, never in Durable Object storage.
Eviction drops it, and the next call reads it again. A 401 from Discord reads it again once, which
picks up a replaced token, since Discord revokes the old one on reset.

**Who holds custody.** Anyone who can deploy the broker can deploy code that opens every stored
token. That makes the broker's deployers custodians of the token vault: the owner, and CI's
`CLOUDFLARE_API_TOKEN`, whose Workers Scripts Edit covers every Worker on the account. This
matches today's boundary, where the GKE deployer can ship a bot host image that reads
`TOKEN_VAULT_KEY`. The dispatch Worker's deployers can make the broker call Discord, but can't
read a token, since the dispatch Worker holds no key.

**Rotation.** An envelope's version names its key. Rotating adds a version under a new key on
hosts and the broker. Hosts re-seal each token as they open it, and the old key goes once storage
holds no envelope under it. A leak of the token key alone exposes tokens, not sessions. Resetting
the bot tokens in Discord recovers from it, and the session key stays.

**In transit.** The sealed token moves from storage to the broker over a service binding inside
Cloudflare. The plaintext leaves the broker only in the TLS connection to `discord.com`. Bot hosts
send no tokens to Cloudflare, and the dispatch Worker and user Workers never see one.

**At rest.** The sealed token sits in D1. The token key sits in the broker's secrets on Cloudflare,
and its root in Secret Manager on GCP. No store holds a plaintext token.

**Rejected:**

- *Bot hosts push the plaintext token to the broker.* It would tie the broker's availability to a
  host, and reverse the one-way seam: a bot whose host is down could make no calls from routes or
  schedules.
- *The broker gets `TOKEN_VAULT_KEY` itself.* It would open Gateway sessions too, so a broker
  deployer could resume any bot's session.
- *The token sealed twice, once per holder.* Either key opens every token, so a second sealing adds
  rotation work and no protection.
- *Secrets Store, one secret per bot.* It is built for operator secrets, not thousands of tenant
  credentials written at runtime.
- *The broker asks a bot host for each call.* Every Discord call would go back through GCP.

**What changes.** "Cloudflare only sees ciphertext" no longer holds. Cloudflare runs the code that
calls Discord, so any broker on Cloudflare sees the token in memory while it calls. What still
holds: no Textile store keeps a token in plaintext, the key never sits beside the ciphertext in
storage, Gateway sessions stay sealed under a key only bot hosts hold, and agent code never sees a
token.

**Proposed DIRECTION wording**, in Architecture's Storage bullet: "stored tokens and Gateway
sessions (encrypted at rest under separate keys: bot hosts hold both, the broker only the token
key, and storage neither)". In Bots, workflows, and voice: "The broker, a Durable Object per bot
on Cloudflare, opens the bot's token in memory to call Discord. Whoever can deploy the broker is
a custodian of every token. Agent code never holds one."

## Reuse

- **Runtime.** `packages/isolate/runtime/*` runs unchanged as the user Worker. Its `fetch` handler
  already takes one JSON request and answers with an outcome. The shim already sends Discord calls
  to `discord.com` with a placeholder token, KV to `kv.textile.internal`, and presence to
  `gateway.textile.internal`. The outbound Worker serves those hosts as `serveBroker` does today.
  Seeding (`seed`, `SUBJECTS`) runs inside the user Worker as it runs in workerd now. Cloudflare
  reuses a user Worker's isolate, so `script.js` exports the workflow's bundle as a function, which
  each run calls for its own module, packages, and Clients (`scriptModule`). That costs about
  0.3 ms of CPU a run over reusing them, and 2.6 ms for a bundle with all of zod (740 KB); not
  evaluating discord.js again saves far more, as a cold start takes about 150 ms.
- **Grants.** `packages/isolate/src/grants.ts` is pure TypeScript over the catalog, so the `Bot`
  object imports `matchOperation`, `checkOperation`, and `checkHost` as they are. The broker's
  Node-only parts stay on the host until it retires: `Buffer` bodies, `fetchPublic`, and the
  Effect-based `DiscordRest`.
- **Workflow host.** `makeWorkflowHost` keeps publishing, enabling, listing, filtering, and
  ordering. Its `run` and `runRoute` call the dispatch Worker instead of `IsolateHost.run`.
  Configuration picks one or the other, so staging switches without a code change.

## Environments

| | Staging | Production |
| --- | --- | --- |
| Account | `492214885e7a580ccc1d141dfdb4dc5f` | same |
| Dispatch namespace | `textile-staging` (`9b414247-a1f9-4129-87a6-c3e451482cc4`) | `textile`, to create |
| Dispatch Worker | `textile-dispatch-staging` at `staging-dispatch.textile.cx` and `staging.textile.cx/workflows/*` | `textile-dispatch-production` at `dispatch.textile.cx` and `textile.cx/workflows/*` |
| Broker | `textile-broker-staging`, no routes | `textile-broker-production`, no routes |
| Storage binding | `textile-storage-staging` | `textile-storage-production` |

Each Worker deploys from CI as `staging-storage` does: on every push to `main` for staging, and by
release for production. The broker deploys before the dispatch Worker, whose binding names it.

## Local development and tests

Miniflare's dispatch namespace binding only proxies to a real namespace on Cloudflare (its
`dispatch-namespace` plugin wraps a remote proxy client), so CI can't use it. Instead, the
dispatch Worker reaches Cloudflare through two narrow seams:

- `Namespace.get(name, outbound)`: `env.DISPATCHER.get` on Cloudflare.
- `Deployer.upload/delete`: the REST API on Cloudflare.

Tests run the dispatch Worker, the broker, and the storage Worker together in Miniflare, as
`packages/storage/src/testing.ts` already runs storage. A test Worker stands in for both seams. It
keeps uploaded modules in memory, and loads them with workerd's Worker Loader binding, which
Miniflare runs locally (`workerLoaders`). Each one's `globalOutbound` is the broker's
entrypoint, with the run's parameters as props. Discord is a fake origin the broker's `REST` client
points at, as the bot host tests do today. So CI runs the whole path, from an event or route
request to a recorded run and a Discord call, without Cloudflare. Unit tests cover what is pure:
upload forms and script names, the envelope that WebCrypto opens and `node:crypto` sealed, and
grant decisions in the `Bot` object.

`pnpm --filter @textile/dispatch dev` runs the same arrangement for local work.

## Migration

Each step keeps staging working, and each is one PR into `main`.

1. **This note.**
2. **Routes on Cloudflare.** `apps/broker` (outbound Worker and `Bot`), and `apps/dispatch` with
   lazy deploy and inbound routes, plus CI deploys for both. Storage gains the option of a service
   binding in `connectStorage`. Bot hosts only change their vault: separate token and session
   keys, and `v1` tokens re-sealed as `v2`. The dispatch Worker deploys with no public route.
   Staging switches when the owner points the `staging.textile.cx/workflows/*` route at it instead
   of the Tunnel, and switches back the same way.
3. **Events, interactions, and ticks.** Bot hosts with `WORKFLOW_DISPATCH_URL` set send runs to
   the dispatch Worker and deploy on enable. The dispatch Worker's cron trigger fires schedules,
   and hosts with the setting stop firing them. The cursor's compare-and-set keeps a tick from
   running twice while both run.
4. **Probes and scripts.** Publishing probes and `discord_script_run` go through the dispatch
   Worker. After this step, a bot host with the setting runs no user code.
5. **Keep the runners off hosts that have the dispatch Worker.** A host with the setting starts no
   runner, and passes a route request that reaches it to the dispatch Worker (`/routes`), so none
   of its paths runs user code. `isolate-host.ts`, `egress.ts`, the `workerd` dependency, and the
   scheduler's host side stay for hosts without the setting: local stdio's scripts, and Textile
   hosted without Workers for Platforms, since Miniflare only proxies a dispatch namespace to a
   real one. DIRECTION's plans for gVisor, NetworkPolicy, and per-bot cgroup limits go, since no
   user code runs on GKE.

#150 (bundling on Cloudflare) and #142 (D1 per bot) build on step 2's upload path. #152 moves MCP
tool calls onto the broker.

## Made by hand

The owner creates these. The PR that needs each one names it.

For step 2:

1. **Namespace token.** An account-owned API token, role **Workers Namespace Editor**, scope
   Specified Namespaces: `textile-staging`. Put it on the dispatch Worker:
   `wrangler secret put CLOUDFLARE_NAMESPACE_TOKEN --env staging`.
2. **Token key on the broker.** `BOT_TOKEN_KEY`, derived from `TOKEN_VAULT_KEY` in Secret Manager
   `textile-staging-token-vault-key` by a script step 2 adds, which reads the root key on stdin and
   prints only the derived one, piped into `wrangler secret put BOT_TOKEN_KEY --env staging` in
   `apps/broker`.
3. **Storage secret.** `STORAGE_SECRET` from `textile-staging-storage-secret`, put on both the
   dispatch Worker and the broker.
4. **Route switch.** When staging is ready, point the Worker route `staging.textile.cx/workflows/*`
   at `textile-dispatch-staging` in the dashboard. Pointing it back at no Worker reverts it.
5. **CI token.** Check that `CLOUDFLARE_API_TOKEN` can deploy a Worker with a dispatch namespace
   binding and a Durable Object. Workers Scripts Edit on the account should cover both.

For step 3:

6. **Dispatch hostname.** A proxied DNS record for `staging-dispatch.textile.cx`, as for
   `staging-storage`, and that hostname added to the Access application that admits the bot hosts'
   service token.
7. **Dispatch secret.** A random `DISPATCH_SECRET`, put on the dispatch Worker and in Secret
   Manager as `textile-staging-dispatch-secret`, which the bot host manifest mounts.

For bots' databases (#142):

8. **D1 token.** An account-owned API token with **D1 Edit**, which creates and queries bots'
   databases. Put it on the dispatch Worker:
   `wrangler secret put CLOUDFLARE_D1_TOKEN --env staging`. Without it, enabling a revision that
   declares the database still succeeds, but its runs fail and say the token is missing.
9. **Binding check.** Enable a workflow published with `database: true`, and check that the
   namespace token's upload of a user Worker bound to the new database succeeds.

For production, the same list with `textile`, plus creating the namespace:
`wrangler dispatch-namespace create textile`.
