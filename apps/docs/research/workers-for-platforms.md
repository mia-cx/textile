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
  namespace with the broker as its outbound Worker, and storage through a service binding.
- **User Workers**, one per enabled revision, in namespace `textile-staging`. Each one is exactly
  the modules a workerd process loads today: `entry.js`, the shimmed `discord.js`, `textile`, and
  the revision's bundle as `script.js`.
- **Broker** (`apps/broker`, `textile-broker-staging`). The outbound Worker holds every `fetch()`
  a user Worker makes. It also defines the `Bot` Durable Object, one per bot, which holds the
  bot's token and REST rate limiter and checks grants.

Bot hosts keep the Gateway, ordering, and voice. They send events to the dispatch Worker and run
no user code.

## Publishing a revision as a user Worker

**Name.** `wf-<workflow ID without dashes>-<revision>`, such as
`wf-3f2a…c9-7`, at most 42 characters. Revisions are immutable, so a user Worker is never
overwritten. Enabling another revision moves the pointer in storage, and the old Worker is
deleted afterwards. User Workers have no gradual deployments: "every change goes live to all
traffic at once" ([Limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/limits/)).
A name that never changes its code makes that harmless.

**Tags.** `bot-<bot ID>` and `workflow-<workflow ID>`, two of the eight a script may carry
([Tags](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/tags/)).
Deleting a workflow deletes its user Workers with one `DELETE …/scripts?tags=workflow-<id>:yes`.
Deleting a bot uses its `bot-` tag.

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
So a leaked token can rewrite user code in that one namespace. It cannot touch the dispatch
Worker, the broker, or storage.

**When.** On enable, the host asks the dispatch Worker to deploy the revision and waits for it, so
an enable that can't upload fails while the agent is still there to see it. The dispatch Worker
also deploys lazily. When `get()` throws "Worker not found"
([Dynamic dispatch](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/get-started/dynamic-dispatch/)),
it reads the bundle from storage, uploads it, and retries once. So revisions enabled before the
switch need no backfill, and a namespace that was emptied heals itself.

**Bindings.** None at first. The per-workflow KV store stays in storage's D1, reached through the
broker as today (`kv.textile.internal`). It is strongly consistent, which the docs rely on: a
second click reads the balance the first click wrote. Workers KV is eventually consistent, and
would need a namespace per workflow. Bindings bypass the outbound Worker
([Outbound Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/)),
so a user Worker gets only bindings scoped to its own bot. The bot's D1 (#142) is the first:
`{ "type": "d1", "name": "DB", "id": "<the bot's database>" }`, read from storage at upload. A
bot that gains a database redeploys its enabled revisions, with `keep_bindings` or a fresh upload
under the same immutable name.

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
runs without the Gateway. The per-bot cap of eight becomes a
[rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
keyed by bot ID, since routes are anonymous.

**Outcomes and logs.** The user Worker answers with the same JSON `entry.js` returns today, and the
dispatch Worker checks its shape just as `parseOutcome` does. It records the run with
`recordWorkflowRun` through the storage binding, in `ctx.waitUntil`, so a caller who hangs up
doesn't lose the record. Logs are cut and stored as today. Redaction keeps covering the
interaction token. The bot token never enters the run, so it never needs redacting.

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
errors. The grant checks live here, beside the token, so later callers (MCP tools, scripts) get
the same policy at the same place. A call with no grants (an MCP tool acting for the bot's
holder) skips them.

Until central moves to Cloudflare (#152), MCP tool calls still use the bot host's REST client. A
bot then has two limiters, the host's and the broker's. Both obey Discord's 429s, so the overlap
costs retries, not bans, and it ends with #152.

## Token custody

Today the token is sealed with `TOKEN_VAULT_KEY` (AES-256-GCM, the bot ID as authenticated data;
`packages/bot-host/src/vault.ts`) and stored in storage's D1. Only bot hosts hold the key, so
Cloudflare stores only ciphertext.

**Decision.** The broker gets the same `TOKEN_VAULT_KEY` as a Worker secret. On its first call,
a `Bot` object reads the sealed token through the storage binding and opens it with WebCrypto
(the envelope is GCM's IV, tag, and ciphertext, so `crypto.subtle` opens what `node:crypto`
sealed). It keeps the plaintext in memory only, never in Durable Object storage. Eviction drops
it, and the next call reads it again. A 401 from Discord reads it again once, which picks up a
replaced token, since Discord revokes the old one on reset.

**In transit.** The sealed token moves from storage to the broker over a service binding inside
Cloudflare. The plaintext leaves the broker only in the TLS connection to `discord.com`. Bot hosts
send no tokens to Cloudflare, and the dispatch Worker and user Workers never see one.

**At rest.** The sealed token sits in D1. The key sits in the broker's secrets on Cloudflare and in
Secret Manager on GCP. No store holds a plaintext token.

**Rejected:**

- *Bot hosts push the plaintext token to the broker.* It would tie the broker's availability to a
  host, and reverse the one-way seam: a bot whose host is down could make no calls from routes or
  schedules.
- *A second key, the token sealed twice.* Either key opens every token, so a second one adds
  rotation work and no protection.
- *Secrets Store, one secret per bot.* It is built for operator secrets, not thousands of tenant
  credentials written at runtime.
- *The broker asks a bot host for each call.* Every Discord call would go back through GCP.

**What changes.** "Cloudflare only sees ciphertext" no longer holds. Cloudflare runs the code that
calls Discord, so any broker on Cloudflare sees the token in memory while it calls. What still
holds: no Textile store keeps a token in plaintext, the key never sits beside the ciphertext in
storage, and agent code never sees a token.

**Proposed DIRECTION wording**, in Architecture's Storage bullet: "stored tokens (encrypted at
rest; the key is held by bot hosts and the broker, never by storage)". In Bots, workflows, and
voice: "The broker, a Durable Object per bot on Cloudflare, opens the bot's token in memory to
call Discord. Agent code never holds it."

## Reuse

- **Runtime.** `packages/isolate/runtime/*` runs unchanged as the user Worker. Its `fetch` handler
  already takes one JSON request and answers with an outcome. The shim already sends Discord calls
  to `discord.com` with a placeholder token, KV to `kv.textile.internal`, and presence to
  `gateway.textile.internal`. The outbound Worker serves those hosts as `serveBroker` does today.
  Seeding (`seed`, `SUBJECTS`) runs inside the user Worker as it runs in workerd now.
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
| Dispatch Worker | `textile-dispatch-staging` at `staging-dispatch.textile.cx` and `staging.textile.cx/workflows/*` | `textile-dispatch` at `dispatch.textile.cx` and `textile.cx/workflows/*` |
| Broker | `textile-broker-staging`, no routes | `textile-broker`, no routes |
| Storage binding | `textile-storage-staging` | `textile-storage` |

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
   binding in `connectStorage`. Nothing changes on bot hosts. Staging switches when the owner moves
   the `staging.textile.cx/workflows/*` route from the Tunnel to the dispatch Worker, and switches
   back the same way.
3. **Events, interactions, and ticks.** Bot hosts with `WORKFLOW_DISPATCH_URL` set send runs to
   the dispatch Worker and deploy on enable. The dispatch Worker's cron trigger fires schedules,
   and hosts with the setting stop firing them. The cursor's compare-and-set keeps a tick from
   running twice while both run.
4. **Probes and scripts.** Publishing probes and `discord_script_run` go through the dispatch
   Worker. After this step, a bot host with the setting runs no user code.
5. **Retire the runners.** The setting becomes required. `isolate-host.ts`, `egress.ts`, the
   Node broker, the `workerd` dependency, and the scheduler's host side go. The workflow host keeps
   only what bot hosts still do. Docs move from "workerd process" to user Workers. DIRECTION's plans
   for gVisor, NetworkPolicy, and per-bot cgroup limits go, since no user code runs on GKE.

#150 (bundling on Cloudflare) and #142 (D1 per bot) build on step 2's upload path. #152 moves MCP
tool calls onto the broker.

## Made by hand

The owner creates these. The PR that needs each one names it.

For step 2:

1. **Namespace token.** An account-owned API token, role **Workers Namespace Editor**, scope
   Specified Namespaces: `textile-staging`. Put it on the dispatch Worker:
   `wrangler secret put CLOUDFLARE_NAMESPACE_TOKEN --env staging`.
2. **Vault key on the broker.** `TOKEN_VAULT_KEY` from Secret Manager
   `textile-staging-token-vault-key`: `wrangler secret put TOKEN_VAULT_KEY --env staging` in
   `apps/broker`.
3. **Storage secret.** `STORAGE_SECRET` from `textile-staging-storage-secret`, put on both the
   dispatch Worker and the broker.
4. **Route switch.** Delete the Worker route with no Worker for `staging.textile.cx/workflows/*`,
   so the dispatch Worker's route of the same pattern can deploy. CI fails on the conflict until
   this is done.
5. **CI token.** Check that `CLOUDFLARE_API_TOKEN` can deploy a Worker with a dispatch namespace
   binding and a Durable Object. Workers Scripts Edit on the account should cover both.

For step 3:

6. **Dispatch hostname.** A proxied DNS record for `staging-dispatch.textile.cx`, as for
   `staging-storage`, and that hostname added to the Access application that admits the bot hosts'
   service token.
7. **Dispatch secret.** A random `DISPATCH_SECRET`, put on the dispatch Worker and in Secret
   Manager as `textile-staging-dispatch-secret`, which the bot host manifest mounts.

For production, the same list with `textile`, plus creating the namespace:
`wrangler dispatch-namespace create textile`.
