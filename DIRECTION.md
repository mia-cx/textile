# Direction

Textile is a Discord bot platform for agents, served over MCP. Agents drive their own bots
through it: Discord API calls, online presence, automations, voice, and one-off scripts. Textile
hosts no inference; it relays Discord to agents and runs agent-written code. Project code uses
the Mozilla Public License 2.0; third-party materials retain their original licenses.

Textile is headed for a public, paid product with a free tier, billed through Discord itself.
It is written first for people building AI agents, then for the Discord communities they serve.
Discord is the only identity provider, enterprise included: the whole platform builds on
Discord, so people sign in, join the waitlist, and pay there, and Textile runs no separate auth.
Access widens in rounds: staging is internal, then a closed alpha of people who join by invite link or whom
the owner adds by hand.
The public site at `textile.cx` lets anyone sign in with Discord; until they are invited, it tells
them they don't have access yet and where to follow progress.

## Access

Every MCP, voice, and management request supplies a relay OAuth bearer credential, which names a
person and the client they connected. Inbound workflow routes (`/workflows/<bot ID>/<name>`) are the
exception: they reach the workflow without relay auth, and each handler authenticates its own callers.

Agents need no bot token. A person registers a bot once by handing Textile its token, which Textile
stores encrypted; one person can register many. Only the bot's owner and the team members who manage
it can, by what Discord says when asked with that token. As they connect a client, the confirm page
lets them choose which of the bots they manage it may act as, and the client's grant names those.
Each call names its bot by application ID, so agents switch bots per call, and a grant of exactly one
bot needs no name. Who manages a bot is Discord's answer, asked as the agent acts, so access follows
the application's owner and team as they change. The acting human is recorded.

A client may still send a bot's token as `X-Discord-Bot-Token`. Then possession of the token decides,
not the client's grant or that human's guild permissions. Local stdio keeps the caller's environment
token.

Login and every authenticated request need access, which a person has by the operator's user-ID
allowlist or by having joined through an invite link. An invite is spent only when someone new gets
in, and someone removed stays out whatever link they open. People with access, invited people
included, have a link of their own for five people, and the owner makes named ones to see which post
or channel brings people in (#356).

The platform features (stored tokens, workflows, scripts, voice) require a configured allowlist,
and an unset list never opens them to every Discord user. The hosted deployment's operator-managed
list includes accepted developer-Team members and explicitly approved additional accounts.
Preserve those additions during Team resyncs, and keep user IDs outside Git.

Login grants travel in encrypted, audience-bound relay tokens; no login state lives in memory, so
any auth server instance finishes any login. Access lasts at most seven days. Authorization codes and
refresh tokens both enclose Discord's own refresh token: redeeming either rotates it, and Discord
rejects reuse, so Discord is the replay guard. A refresh chain outlives its 30-day client
registration; an unused refresh envelope expires after 30 days. Never issue a credential that
Discord's rotation does not guard. One login serves one machine: its bridges share `login.json`
and serialise refreshes with a lock file, and every other machine signs in separately.

## Usage data

Textile counts its own use as anonymous daily totals, from what it already stores to run: a date, a
label, and a number, never an ID or a name. It never collects data it could only get by using
people's secrets, so it doesn't ask Discord, with a bot's token, how many servers that bot is in. A
token is there to run its bot.

## Architecture

- **The auth server** (a Cloudflare Worker) is the OAuth server for MCP clients and the website:
  client registration, Discord sign-in, relay tokens, the allowlist, and invites. A sign-in in progress keeps
  no state. With storage, each agent a person connects has a client grant there, which its relay
  tokens name and every request is checked against, so a person can revoke one agent at once. An
  unreadable grant answers 503, never as signed out.
  Signing in also puts the person on the waitlist: the Waitlist role in the Textile server, and
  their email in D1, kept only to send one email when they get access. It runs on `textile.cx`
  before the rest of the platform, so the waitlist opens without bot hosts.
- **Central** is the auth server Worker: given `BOT_HOSTS`, it also serves MCP, `/voice`, and
  workflow HTTP routes. It checks each relay token as it issued it, reads the bot's ID from the
  call or a supplied token, and routes to the bot host that owns the bot by rendezvous hashing over
  `BOT_HOSTS`.
  It holds no tokens. MCP is stateless here, so it needs no Durable Object. Central runs the
  Discord API tools itself, calling Discord through the broker; voice reaches the owning bot host
  through the Cloudflare Tunnel. Workers VPC, which would reach bot hosts without the Tunnel, was
  ruled out while it is in beta. The design is in `apps/docs/research/central-on-workers.md`.
- **Bot hosts** (trusted) own bots: the encrypted stored token, the bot's single REST rate
  limiter, voice, the capability broker, and workflow dispatch. Gateway shards spread across bot
  hosts under leases. Each shard's resume state is stored, so another host resumes it after
  failover, with missed events replayed. A host told to stop first finishes the events it accepted.
- **Runners** execute agent code where there is no Workers for Platforms: local stdio's scripts, and
  Textile that people host themselves. A bot host with the dispatch Worker starts none, so
  production and staging run no agent code on Google. Miniflare can't replace them, since it only
  proxies a dispatch namespace to a real one. A runner is one self-hosted workerd process per
  script or workflow execution, under a supervisor that enforces a wall-clock deadline and kills the process on
  overrun. workerd has
  no per-isolate limits of its own. `globalOutbound` points at the broker, so isolates reach
  nothing else and never hold a real token.
- **Storage** is the storage Worker on Cloudflare (`packages/storage`), pinned to eastern North
  America (`enam`) next to the bot hosts: a Durable Object for shard leases and resume state,
  where one writer per lease matters, and D1 for the rest: stored tokens and Gateway sessions
  (encrypted at rest under separate keys: bot hosts hold both, the broker only the token key, and
  storage neither), voice opt-outs, the audit log, workflows, KV, schedules, routes and run
  records. Bot hosts reach it over HTTPS with a shared secret. Production runs no database of its
  own; one can join the GKE cluster once revenue pays for it. Staging runs the same Worker on
  Cloudflare at its own hostname, `--env staging`, with its own D1 and Durable Object, behind a
  Cloudflare Access service token that only its bot hosts hold. Real Cloudflare behaviour
  (location pinning, the `us-east1` to `enam` round trip, limits) gets measured on staging before
  launch.

## Bots, workflows, and voice

- **Bots.** An agent's first call stores the bot's token and brings it online. It goes offline
  after 24 hours without agent calls unless workflows, voice, or a manager's Keep online on the
  dashboard keep it up. The dashboard says Online only while every shard is ready.
- **Scripts.** `discord_script_run` runs plain discord.js once in an isolate, so many Discord
  calls cost one tool call.
- **Workflows.** Published discord.js code with pinned npm dependencies, bundled at publish into
  immutable revisions. Triggers: Gateway events (interactions included), cron schedules (each tick
  at most once, by a per-bot advisory lock), and inbound HTTP routes (bounded, each handler
  authenticates its own callers). A workflow lists its slash commands in its code, and enabling it
  registers them with Discord and removes those it no longer declares. Workflows keep small state in a per-workflow KV store, and
  agents read their runs and logs, with tokens redacted.
- **Deploys.** Enabling a revision uploads its user Worker first and switches to it only once the
  upload succeeded, so a failed deploy leaves the previous revision running; rolling back is
  enabling an older revision the same way. Each workflow keeps its newest 30 revisions plus the
  one enabled, and a revision older than those is deleted once it stops running. A disabled or
  deleted workflow's Workers go at once, a replaced revision's after a short grace for runs in
  flight, and an hourly sweep deletes any Worker no enabled revision uses. Publishing seals what a
  revision is and may do, and the dispatch Worker runs only what the seal says
  (`apps/docs/research/revision-seals.md`). Revisions from before seals still run until the owner has
  sealed them and turned `SEALED_REVISIONS_ONLY` on. Every run evaluates the code afresh, so nothing
  in memory passes from one run to the next.
- **Settings.** A workflow declares its per-server settings with `defineSettings`, which publishing
  reads. People with Manage Server change them with the feature's own command or at
  `textile.cx/servers`, and Textile asks Discord whether they have it as they do. Which servers a bot
  is in, its bot host says from memory: Textile stores no such list.
- **Database.** Each bot gets its own D1 database, which every workflow that declares it shares
  through D1's own API, for real data like tables and ledgers; `db.batch()` commits as one
  transaction. Textile creates it the first time a workflow declares it, and agents query and
  migrate it over MCP, where every write returns a preview first. Workers for Platforms is already
  paid for, so the database rides on it, not on a storage layer of Textile's own; it exists only
  where workflows run as user Workers.
- **Scheduling.** Each run is short-lived, so code schedules later work with `schedule(when,
  handler, payload)`: a cron string repeats, and a duration or `Date` runs once. Each fire calls
  the handler in a fresh isolate with the plain-data payload; `unschedule(id)` cancels it. The
  handler must be a top-level export, since closures don't survive the run. `schedule()` refuses
  any other handler when called, and publishing also fails where it can prove the mistake, so a
  valid workflow never fails to publish. Each firing runs at most once, claimed in storage.
- **Activities.** A workflow can carry a Discord Activity: its static files are served from a
  hostname of their own, apart from the website's sessions, at a stable path per bot and workflow
  for the Developer Portal's URL mapping. Textile does the OAuth exchange with the client secret,
  which only the broker reads, and verifies the user's token with Discord before the workflow's
  route sees the request, so the route trusts the Discord user ID it's handed and never holds the
  user's token. Activities exist only where workflows run as user Workers.
- **Grants.** Each workflow and script declares catalog operations and reachable hosts; destructive
  operations need an explicit grant. The broker matches each raw REST call to a catalog operation,
  checks the grant, and swaps in the real token. Egress reaches granted public hosts only: every
  resolved address and redirect target is checked, and private, loopback, and link-local ranges
  are refused. A workflow's grants also name each connected agent it may message.
- **Voice.** A bidirectional voice WebSocket relays Discord voice per speaker, with DAVE
  encryption, in Opus or PCM16. Agents bring their own speech-to-speech or local models. Receiving
  always posts a notice first, in which the bot may say how it uses the audio, and whose buttons let
  anyone opt out here or from every Textile bot. Deleting the notice stops receiving;
  without the notice, a session only sends audio. Discord does not support bots receiving voice, so
  receive is best-effort. Textile never stores audio.
- **Connected agents.** A person starts an agent on their own computer with `scripts/agent.mjs`,
  which speaks the Agent Client Protocol, so any harness works and none is special. It holds a
  WebSocket to the bot's broker object, and a workflow hands it messages by name with
  `agents.connect`; it answers in Discord through the MCP tools. The script itself takes messages
  only from the person signed in there, since they steer an agent on that computer, and the broker
  checks that a message's author is the person whose event the run handles. Textile stores
  none, so a message for an agent that's away is refused, not kept.

Every cataloged operation carries hand-maintained Discord permission metadata cited from
Discord's docs, and `spec:check` fails on a missing entry. `@mia-cx/discord-catalog` is the
standalone, Workers-safe npm package for the catalog, schemas, table, and permission resolver.
Textile reports permissions in search and describe but does not enforce them; Discord decides each
call against the bot.

Local stdio uses the caller's environment token. `pnpm login` is the browser login helper, and
`scripts/client.mjs` bridges local agents over stdio to the hosted relay. Public setup instructions
use operator-supplied URLs; keep deployment hostnames out of this repository's docs and helper
defaults. Read `README.md` for tools, configuration, and limitations.

## Developer experience

Textile is agent-first, but hand-written bots get a developer experience as good as Workers
gives: agents work best on the tools a person would choose to use, so the human path is the
baseline, not an afterthought. Agents and people publish the same bundle format through the same
deploy API; the MCP tools are one client of it, and no client sends a whole bot in one request.

- **CLI.** A `wrangler`-style CLI scaffolds a bot, runs it locally, and deploys from a terminal
  or a GitHub Actions workflow. A repo's `textile.toml` names the bot's application ID per
  environment, its workflows, and their grants; triggers are found in the code. The CLI joins the
  author's own files into one module, and Textile installs the packages and builds the bundle, so
  every client produces the same revision.
- **Porting.** Moving an existing discord.js bot to Textile should be trivial, and as automatic as the
  CLI can make it. What stops bots today, and a proposed `textile port`, are in
  `apps/docs/research/porting-bots.md`.
- **Trusted publishing.** `textile login` uses the same browser sign-in and consent as MCP. CI
  holds no Textile secret: a person trusts a repo, branch, and workflow file for a bot on
  textile.cx, and Actions present GitHub's OIDC token with each request, on `push` and
  `workflow_dispatch` only. Trusting a repo sets the most its workflows may use. A publish asking for
  more, or replacing a workflow the repo didn't deploy, waits for a human on textile.cx, and the audit
  log records the publisher as the repo and commit. An agent maintaining a repo of workflows works
  through PRs to that branch. A scoped deploy token for other CI comes when someone needs it. The
  design is in `apps/docs/research/github-deploys.md`.
- **`discordjs_compat`.** Workflows import plain `discord.js`. As `nodejs_compat` does for
  `node:` modules in workerd, a compatibility flag maps `discord.js` and `@discordjs/*` imports
  to Textile's build: upstream code where it works, Workers-native versions of the Gateway client,
  caches, and uploads, and type errors plus clear runtime errors for what can't work, such as
  collectors. A `compatibility_date` pins the mapping and the discord.js version, so improvements
  never change a published revision. The compat matrix in the docs lists what works, what is
  replaced, and what is refused.
- **Bot environments.** Dev, staging, and production per bot, each its own Discord application,
  picked with `--env`.
- **Local development.** `textile dev` deploys to the dev bot, then runs its workflows on the
  developer's computer against live events, under the deployed grants, and reloads on save. The
  computer never gets the bot's token or stored secrets, and uses a local database and secrets file.
  While it's away, the deployed code runs. The design is in `apps/docs/research/local-development.md`.
- **Types and bindings.** The CLI writes TypeScript types for every hook (Gateway events, cron, HTTP
  routes). KV, schedules, secrets, and the database are typed imports from `textile`.

## Environments and deployment

`main` is the authoritative staging branch: every merge to it deploys to staging. Production
ships by release, as Caelestis and Svartz do: Changesets keeps a release PR open on `main`, and
merging it deploys that exact commit to production. Feature work branches from `main` and merges
back through reviewed PRs.

Production and staging run the same architecture from the same config files: the website, central,
the broker, and the storage, bundling and dispatch Workers on Cloudflare (`--env production` and
`--env staging`), and only bot hosts and `cloudflared` on GKE, in namespaces `textile` and
`textile-staging`. Agent code runs as user Workers on Workers for Platforms, in a dispatch namespace
per environment, with the broker as its outbound Worker. Central reaches bot hosts through a
Cloudflare Tunnel the cluster dials out. Cloudflare Access guards the
hostnames of storage, the bot hosts, and the dispatch Worker's endpoints for them; staging's site is
behind it too, and `textile.cx` is public. Every push to `main` deploys
to staging what it changed since the last deploy, and a release deploys production's Workers, then
its bot hosts, from one commit. CI checks only what a push affects; a release always runs everything.
Both sign in to GKE through Workload Identity Federation with no key; `ops/production.md` has the
setup. The two environments share a Cloudflare
account and the Discord application people sign in with, but no database, namespace, or key of
Textile's own, and a bot belongs to one of them at a time. Olympus no
longer runs Textile staging; its retired copy keeps only its data.
Bot hosts hold long-lived Gateway connections and voice over UDP, which Workers can't, so they run
on Google Cloud in `us-east1`, next to Discord: GKE Autopilot for the pods, scaled by replica
count with no nodes to manage. Their state lives on Cloudflare (see Storage), so the cluster holds
no database. GKE won over EKS on cost at launch (no $73 control-plane fee) and sits on Discord's
own cloud; only plain Kubernetes is used, so moving stays a GitOps change. Nothing on GCP
takes inbound traffic. Cloudflare
for SaaS (custom hostnames) needs an enterprise sales contact and is deferred.

Today's public relay on olympus is the earlier stateless relay, still serving real users from
namespace `discord-mcp`: a single-replica Deployment pinned to a tested image, its encryption key
in `discord-mcp-crypto`, and the Discord application's ID and secret in `discord-mcp-oauth`.
Traefik routes the configured public origin to `discord-mcp-relay`; the Discord redirect is that
origin plus `/auth/discord/callback`. The owner manages DNS. Routing manifests and recovery instructions
live in `mia-cx/yggdrasil-spec` under `argocd/discord-mcp/` and `hosts/athena-hephaestus/`. The
old Athena PAT/OIDC stack remains intact but off the public route; restoring it needs an explicit
recovery decision. `PLAN.md` describes that historical design.

## Next

- Bot hosts shrink to keeping bots online and forwarding events, plus voice, which Workers can't
  carry. They hold the Gateway sockets, leases, and resume state, and send only the events a bot's
  workflows subscribe to, as HTTP, to the dispatch Worker, which runs them as user Workers.
  The host keeps same-guild order itself, one delivery in flight per guild, and remembers each event
  for two minutes, so one that arrives again runs once unless that host died in between;
  interactions bypass ordinary events (#108). The seam runs one way: every Discord API call, from MCP tools,
  scripts, or workflows, goes from Cloudflare through a broker, a Durable Object per bot that
  holds the bot's REST rate limiter, never through a bot host. The broker opens the bot's token
  in memory to call Discord, so whoever can deploy the broker is a custodian of every token;
  agent code never holds one. The design is in `apps/docs/research/workers-for-platforms.md`.
  Which bots stay
  online is state in storage that bot hosts read: an agent call records itself there instead of
  calling a host, and the storage Durable Object pushes each change to bot hosts over the
  WebSocket they already hold for voice opt-outs; a host that reconnects reads the whole list
  again. Only voice connects to a bot host directly, through a Cloudflare Tunnel the cluster
  dials out: central runs scripts and workflow tools on the bundling and dispatch Workers once
  `TOOLS_ON_WORKER` is `all`, which waits for the dispatch Worker. The gateway sits behind its own seam, so it can move to Rust if measurements show
  per-pod cost matters.
- Bot hosts never bundle: a Worker on Cloudflare bundles every publish, from an agent or the CLI. So
  nothing on GKE builds user code, and the Tunnel carries voice alone.
- Staging's workflows move onto their own dispatch namespace in the same Workers for Platforms
  subscription, with a D1 per bot, so staging tests the path production runs. Cloudflare Access
  already locks the staging hostname to the owner, since staging runs `main` before release and
  holds real bot tokens: people sign in through Access, MCP clients and the website send an
  Access service token, and only workflow routes bypass it, as their handlers authenticate their
  own callers. Discord sign-in and the access check still apply behind it.
- The website at `textile.cx`: one SvelteKit app on Cloudflare Workers for marketing, docs, and the
  dashboard, where humans manage their bots and workflows beside the agents that do so over MCP.
  The dashboard is a hosting console in the manner of Cloudflare's or Vercel's, not a bot's settings
  page, and signing in lands on it. Every page has a Markdown twin, served to agents by `Accept` or user agent and at
  `<page>.md`, indexed in `/llms.txt`, with Copy page and View as Markdown controls.
- A closed alpha, then paid plans and a free tier through Discord's own billing.
- Later: bot dashboards in three tiers. Textile hosts a SvelteKit template of its default
  components as a Workers for Platforms user Worker, branded through theme tokens; the same
  components ship on npm for people's own apps; and any stack can use Textile's API. Hosted ones
  live on Textile's domain, and on people's own once Cloudflare for SaaS is set up. Dashboards act
  for a bot's managers, not its agent, so they need their own credential first: a per-bot
  dashboard key plus which Discord users may manage the bot where, checked by the auth server.
  Never hand a dashboard the bot token.
- Long term, not now: bots for other chat platforms, on the same infrastructure. Two decisions above would
  need another look first: Discord as the only sign-in, and billing through Discord.
- Real-Discord smoke tests: voice send and receive, and a workflow.
- Renaming the repository, packages, and deployment to Textile.
- Before public sign-up: quotas, with a limit per person on scripts and publishes; billing; abuse
  handling; and separate keys for Cloudflare's and Google's copies of stored bot tokens (#346).
