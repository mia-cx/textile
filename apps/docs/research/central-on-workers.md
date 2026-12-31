---
title: Central on Workers
description: How central's MCP, OAuth, workflow routes, and voice sockets move from the Node server on GKE to Cloudflare Workers, with only voice reaching a bot host through the Tunnel.
---

Central is the `central` tier of the Node server (`apps/server`, `DISCORD_MCP_TIER=central`),
one Deployment on GKE behind the Cloudflare Tunnel. It holds no tokens. DIRECTION puts it on
Cloudflare, with only voice reaching a bot host (#152, epic #159). This note decides how, for
staging first; production repeats it.

Docs cited here:

- [MCP Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)
- [Cloudflare: MCP transport](https://developers.cloudflare.com/agents/model-context-protocol/transport/)
- [Workers WebSockets](https://developers.cloudflare.com/workers/runtime-apis/websockets/)
- [Workers VPC](https://developers.cloudflare.com/workers-vpc/) and [VPC Networks](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/)
- [Workers for Platforms](./workers-for-platforms.md), this repository's design for the dispatch Worker and broker

## What central does today, and where each part goes

| Today (`apps/server`) | On Cloudflare |
| --- | --- |
| OAuth: `/register`, `/authorize`, `/token`, `/auth/discord/callback`, both `/.well-known` metadata documents (`packages/login`) | The auth Worker (`apps/auth`), which already serves the same `packages/login` on `textile.cx` |
| The `/mcp` front: relay token, allowlist, `Origin`, bot token's shape (`createRelay`) | The auth Worker |
| Recording each agent call in storage, so bot hosts bring the bot online (`recordAgentCalls`) | The auth Worker, through a service binding to storage |
| Running MCP requests: forwarded to the bot host that owns the bot (`forwardToBotHosts`) | Discord API tools and scripts on the auth Worker through the broker; workflow tools on the auth Worker against storage and the dispatch Worker; voice tools on the owning bot host |
| `/voice` WebSockets: forwarded to the owning bot host (`forwardVoiceToBotHosts`) | The auth Worker, through the Tunnel to the owning bot host |
| `/workflows/*` routes (`forwardRoutesToBotHosts`) | The dispatch Worker (#173) once its route switch is made; until then the auth Worker, forwarding to the owning bot host |
| `/health/*` | The auth Worker |

So central and the auth server become one Worker. They already share their sign-in code, their
settings, and their issuer: the relay tokens the auth server issues are the ones central checks.
Merging them leaves one Worker per environment holding `OAUTH_ENCRYPTION_KEY`, not two. The
Worker keeps its name, `apps/auth`; central's paths are off unless `BOT_HOSTS` is set, so
production's auth server, which has no bot hosts yet, is unchanged.

## MCP on a Worker

**Transport.** Textile's MCP is stateless Streamable HTTP. Each `POST /mcp` carries one JSON-RPC
message and gets one answer ("The body of the POST request MUST be a single JSON-RPC request,
notification, or response"), and the server assigns no `Mcp-Session-Id`, which the spec allows: a
server "MAY assign a session ID". The relay already builds a fresh server per request
(`createMcpHandler(..., { legacy: 'stateless' })`) and answers the optional `GET` stream with
405. A stateless handler "has no MCP session"
([Cloudflare: MCP transport](https://developers.cloudflare.com/agents/model-context-protocol/transport/)),
so central on Workers needs no Durable Object for MCP. State that must outlive a request is
keyed by bot or by person, and already lives in storage or in the bot's broker.

**Authentication.** Unchanged: `login.authorize` checks the relay token and the enclosed Discord
grant, and the allowlist, on every request; `X-Discord-Bot-Token` names the bot. The Worker never
stores the token.

**Execution, in stages.** One request is one JSON-RPC message, so the Worker can route by message:

1. **Forwarded.** The Worker forwards every MCP request to the bot host that owns the bot, as
   central does today, through the Tunnel. This lets the central Deployment go first.
2. **Discord API tools on Cloudflare.** A `tools/call` for a Discord API tool runs on the Worker.
   First, its request validation must run there: `validateBody` compiles each operation's JSON
   Schema with Ajv when called, and Workers refuse code generated from strings at run time, so the
   validators are compiled at build time instead (Ajv's standalone code, written by
   `packages/discord-api/scripts/body-validators.ts` and provided as `BodyValidators`), and tests
   check they judge every body as the runtime ones do. The auth Worker's build writes them, and it
   loads the tools only when `TOOLS_ON_WORKER` is `api` or `all`, so an auth server that runs none never
   evaluates them. Its Discord calls go to the bot's `Bot` Durable Object through two RPC methods
   that only central's Durable Object binding reaches, never the outbound Worker's `fetch` path,
   which stays grant-checked: `verifyAgent(botId, token)` checks the agent's token with Discord
   before the tool runs, answering 403 `invalid_bot_token`, 429, or 502 as a bot host does, and
   `agent(botId, token, call)` makes each call. Both act with the token from the agent's request,
   without grants, as on a bot host: the agent holding the bot's token may do anything the bot may.
   As on a bot host, only the token Discord last accepted for the bot checks in through the bot's
   buckets, which its workflows share, with rejections counted in a guard of its own; any other
   token, forged or freshly reset, is checked on a limiter of its own, so whoever can name a bot's
   public ID can't trip its guard. The call and its tagged error cross RPC as plain data
   (`@textile/discord-api/remote`), so a tool fails as it would on a bot host. The bot's limiter is
   the broker's, which waits out a rate limit up to ten seconds; bot hosts fail an agent's call at
   once. Every other message (`initialize`, `tools/list`, scripts, workflow and voice tools, the
   guide resource) is still forwarded, so the tool list stays the bot host's until the last stage.
3. **Scripts and workflow tools on Cloudflare.** `discord_script_run` bundles its source with
   esbuild before it runs, which a Worker can't, so it moves with publishing: both bundle through
   the bundling Worker, and run through the dispatch Worker's `/scripts`. Publishing probes
   through the dispatch Worker; enabling, disabling, and deleting write storage, which already
   announces the bot's change to bot hosts (`announceBot`); secrets seal with the workflow secret
   key, as the broker opens them. Bot hosts drop their cached enabled revisions when storage
   announces a change, so the host that orders a bot's events reads the new list. Then only the
   voice tools are forwarded, and `initialize` and `tools/list` answer on the Worker.

**Recording agent calls.** As central does: `useBot` in storage with the token's mark and the token
sealed for bot hosts under `BOT_HOST_SECRET`'s handoff key. The Worker seals with WebCrypto
(HKDF-SHA-256, AES-256-GCM) into the same envelope `createHandoff` opens, since the bot host
package (native Opus, `ws`) can't bundle into a Worker. Storage is reached through a service
binding, as the broker and dispatch Worker reach it.

## Voice through the Tunnel

Discord voice runs over UDP, so it stays on the bot host that holds the bot's voice connection:
the bot's REST owner, `ownerOf(BOT_HOSTS, botId)` by rendezvous hashing.

**Route.** The Worker admits the upgrade with the same checks as `/mcp`, picks the owner, and
fetches its `/voice` with `Upgrade: websocket`, `Authorization: Bearer <BOT_HOST_SECRET>`, and the
bot token. When "the WebSocket handshake completed successfully, … the response has a
`webSocket` property"
([Workers WebSockets](https://developers.cloudflare.com/workers/examples/websockets/)), and the
Worker returns that 101 response as is, without `accept()`, so the client's socket is joined to
the host's and the Worker relays no frames in JavaScript. Any other answer is passed on with its
status, `Content-Type`, and `Retry-After`, with three exceptions. The host's 401 means it refused
the Worker's secret, not the caller's login, and becomes 502 `bot_host_rejected_central` as today.
A redirect is never followed, since it would carry the bot token and the Access token elsewhere,
and becomes 502 `bot_host_redirected`. And a 5xx Cloudflare generated for the hop becomes 503
`bot_host_unavailable` with `Retry-After`, as an unreachable owner does. Cloudflare marks its own
errors with `cf-error-type` or `cf-error-origin`, headers present "only on Cloudflare-generated
error pages, not on errors forwarded from your origin server"
([Cloudflare error headers](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-error-headers/)).
A Tunnel with no connection answers 530 (error 1033), possibly in JSON, and `cloudflared`
reaching no pod answers 502 in HTML. Bot hosts answer every error in JSON and never 530, so 530,
either header, or a 5xx in anything but JSON is the hop's, and `/mcp` maps it the same way. A
workflow route passes on what the workflow's fetch handler answered, which may be a JSON 530 of
its own, so there only the headers or a 5xx in anything but JSON count. Close codes pass both
ways, so a bot going offline still closes the agent's socket with 1001. Central can't see a joined
socket again, so it sends the agent's client grant along (`X-Discord-MCP-Grant`), and the bot host
checks it in storage once a minute and closes a revoked agent's socket with 1008.

**Addressing.** Each bot host gets a public hostname on the Tunnel, such as
`staging-bot-host-0.textile.cx`, pointing at its own pod
(`http://textile-bot-host-0.textile-bot-host.textile-staging.svc.cluster.local:3000`). The
Tunnel carries WebSockets. Cloudflare Access guards those hostnames with a service token only the
Worker holds, and the bot host still demands `BOT_HOST_SECRET`. The Worker's `BOT_HOSTS` maps each
host's name, exactly as the bot hosts' own `BOT_HOSTS` lists it, to the URL the Worker reaches it
at, so both sides hash the same names and agree on the owner. A host that isn't the owner, as
during a change to the list, answers 503 `bot_moved` and the agent retries.

**Fetches to its own zone.** The bot hosts' hostnames are in the Worker's own zone, `textile.cx`.
By default, a Worker's fetch to its own zone is "routed to the zone's origin server, ignoring any
Workers mapped to the URL", and skips Cloudflare's security settings
([`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)),
so Access would never check the service token. The auth Worker turns on that flag, with which such
requests "loop back to the 'front door' of Cloudflare" and are handled as any request from the
internet: Access admits the service token, and the Tunnel carries the request to the pod. The same
default is why the site reaches the auth Worker through its `AUTH` service binding: a fetch from
the site to `staging.textile.cx/register` would skip that path's Worker route and go to the zone's
origin, which no longer exists once central leaves GKE.

**Rejected:**

- *Workers VPC.* A VPC Network binding reaches "any hostname or IP address reachable through the
  bound Cloudflare Tunnel", with no public hostnames or Access. But Workers VPC is "currently in
  beta", and its docs say nothing of WebSockets or of resolving cluster DNS names. Worth
  revisiting at GA: it would replace the per-host hostnames and their Access application.
- *One Tunnel hostname with a router pod.* A pod would route each socket to its owner: a central
  pod again, in the data path of every voice frame.
- *Any bot host relays to the owner.* Every host would need OAuth's key to authenticate agents,
  and half of all voice traffic would cross two pods.
- *A Durable Object holding each voice socket.* It would relay every frame through Cloudflare for
  no gain: the audio still has to reach the host holding Discord's UDP connection.

## What stays on GKE

Bot hosts (Gateway, voice, leases) and `cloudflared`. The Tunnel carries only the Worker's
requests to bot hosts: MCP until stage 3, then voice and voice tools alone. Nothing on GKE serves
a public hostname of its own.

## Staging cutover

Each step is one PR into `main`, and staging keeps working between them.

1. **The Worker, unrouted.** `apps/auth` serves central's paths when `BOT_HOSTS` is set, and gains
   `env.staging`, deployed by CI while the repository variable `CENTRAL_WORKER` is `on`, with no
   routes. Bot hosts admit `cloudflared`, so their Tunnel hostnames work once they exist. The
   staging site's `AUTH` binding names it, so the site signs people in through it from then on;
   the Worker must exist, with its secrets, before this merges. MCP clients don't reach it yet.
2. **Cutover.** The Worker also forwards `/workflows/*` to the owning bot host, since staging's
   dispatch switch waits on #149, and `deploy/staging/` drops the central Deployment, its Service,
   NetworkPolicy, and secret mounts. Merging changes no traffic: `kubectl apply` doesn't delete
   the running Deployment, and bot hosts keep letting it in. The owner then points central's
   Worker routes, which are Worker-less today, at the Worker by hand, as the dispatch switch is
   made, checks staging end to end, and deletes the Deployment. Pointing the routes back at no
   Worker switches back while the Deployment runs. A later PR drops the Deployment from the bot
   hosts' NetworkPolicy.
3. **Workers-safe request validation**, compiled at build time (stage 2 above).
4. **Discord API tools on the broker** (stage 2 above). Central binds the broker's `Bot` objects,
   so CI deploys the broker before it, and the broker's secrets must be put before that deploy.
   The tools run here once `TOOLS_ON_WORKER` is `api`, in a change of its own; until then, every
   message still reaches the bot host.
5. **Scripts and workflow tools on Cloudflare** (stage 3 above), in three steps:
   1. **Workers-safe.** Workflow management, the script and workflow tools' definitions, and the
      intent and event catalogue move out of the modules that start processes, into
      `@textile/isolate/cloud`, whose test checks it needs no Node module a Worker lacks. The
      bundling Worker also compiles scripts (`/script`) and finds hard-coded IDs (`/ids`), the
      two things publishing and scripts used esbuild for outside a bundle. Bot hosts are
      unchanged.
   2. **Bot hosts follow storage.** A bot host reloads a bot's enabled revisions when storage
      announces the bot changed, rather than only after its own changes, and the broker seals
      workflow secrets, which only it and bot hosts hold the key for.
   3. **The tools on central.** With `TOOLS_ON_WORKER` set to `all`, central answers every MCP
      message but a voice tool's call: it lists every tool, voice's included, from definitions
      that load in Workers (`@textile/bot-host/voice-tools`), compiles scripts on the bundling
      Worker and runs them on the dispatch Worker, and manages workflows with
      `makeWorkflowManager`, probing on the dispatch Worker and asking the broker to seal
      secrets. A script runs as the token its agent's call was checked with: the broker keeps the
      token Discord last accepted in memory, and the run names it by its mark; it never falls back
      to a stored token with another mark. Each bot runs one script and one probe at a time, as a
      bot host's run queues order them: central takes a turn from the bot's broker object, which
      ends with the run or when its caller goes away. Releasing a bot's
      last workflow keeps it online for its idle time, as a bot host does. The setting needs the
      dispatch Worker, so it waits for workflows on Workers for Platforms (#149). Then the Tunnel
      carries voice alone.

The hand steps are in `ops/production.md`, under "Central on Cloudflare": the Worker's secrets, the
per-host Tunnel hostnames with their Access application and service token, the repository
variable, the route switch, retiring the Deployment, and the broker's secrets.

## Production

The same Worker, `env.production`, on `textile.cx`, with central's routes in its config and
production's bot hosts in its `BOT_HOSTS`. A release deploys it after the Workers its bindings name.
