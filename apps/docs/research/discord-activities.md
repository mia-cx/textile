---
title: Discord Activities on Textile
description: How a workflow carries a Discord Activity: where its files are served, how its users sign in, and how its API reaches the bot's data.
---

Solum needs a Discord Activity that shares its bot's data (#157). This note records what Discord
and Cloudflare document, and the design those facts led to. It covers the dispatch Worker on
Workers for Platforms; Activities don't exist where bot hosts run workflows in their own workerd.

Sources:

- Discord: [Building an Activity](https://docs.discord.com/developers/activities/building-an-activity),
  [Networking](https://docs.discord.com/developers/activities/development-guides/networking),
  [Local development and URL mapping](https://docs.discord.com/developers/activities/development-guides/local-development),
  [Application commands](https://docs.discord.com/developers/interactions/application-commands),
  [Change log](https://docs.discord.com/developers/change-log) (the July 2025 CSP change)
- Discord's OAuth2 reference: [Get Current Authorization Information](https://discord.com/developers/docs/topics/oauth2#get-current-authorization-information)
- Cloudflare: [Static assets for Workers for Platforms](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/static-assets/),
  [Direct upload of static assets](https://developers.cloudflare.com/workers/static-assets/direct-upload/),
  [Worker script routing with assets](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/),
  [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

## What Discord does

**Launching.** A `PRIMARY_ENTRY_POINT` command (type 4) is "the primary way to invoke an app's
Activity". An app has at most one, global only. Its `handler` is `1` (`APP_HANDLER`: "The app
handles the interaction using an interaction token") or `2` (`DISCORD_LAUNCH_ACTIVITY`: Discord
launches it and posts a message, "without coordinating with the app"). Enabling Activities creates
a default one, "Launch", with handler 2. With handler 1, the app answers with `LAUNCH_ACTIVITY`,
interaction callback type 12. discord.js 14.27, which Textile pins, sends it as
`interaction.launchActivity()`, through the same interaction callback every other answer uses, so
the broker's grants already cover it (the `interaction` family).

**The proxy.** An Activity loads at `https://<application ID>.discordsays.com`, and Discord's
proxy forwards every request through the Developer Portal's URL mappings. The root mapping `/`
serves the HTML. Targets have no protocol and "must point to a directory", and a target may carry
a path, which replaces the prefix. Requests used to need a `/.proxy/` prefix; since July 2025 the
CSP allows `https://<app ID>.discordsays.com/*`, and `/.proxy/<path>` still works. Discord's proxy
runs on Cloudflare Workers, and its docs name no header it adds, so a target can't tell a proxied
request from a direct one.

**Sign-in.** The client calls `discordSdk.commands.authorize({ client_id, response_type: 'code',
scope, ... })`, posts the `code` to its own server at `/api/token`, and the server trades it at
`POST https://discord.com/api/oauth2/token` as `application/x-www-form-urlencoded` with
`client_id`, `client_secret`, `grant_type=authorization_code`, and `code`, with no `redirect_uri`.
It answers `{ access_token }`, which the client hands to `discordSdk.commands.authenticate`. The
Portal still needs one OAuth2 redirect; Discord's guide uses `https://127.0.0.1`. Discord warns to
treat anything the client says as possibly forged, and to ask Discord with the user's token instead.

## What Cloudflare does

User Workers in a dispatch namespace take static assets. The upload is three steps: `POST
…/scripts/<name>/assets-upload-session` with a manifest of each path's 32-hex hash and size, then
`POST …/workers/assets/upload?base64=true` for each bucket of hashes Cloudflare asks for, with the
session's JWT, each part named by its hash, base64, and typed with the MIME type it is served as;
the last upload answers 201 with a completion JWT. The script upload's metadata names it in
`assets: { jwt, config }`, and binds `{ "type": "assets", "name": "ASSETS" }`. Wrangler hashes a
file as the SHA-256 of its base64 plus its extension, cut to 32 hex digits. A version holds up to
100,000 files on a paid plan, each at most 25 MiB.

By default an asset that matches is served before the Worker runs. `run_worker_first: true`
reverses that; the Worker then serves files with `env.ASSETS.fetch(request)`.

## Decisions

**An Activity belongs to a workflow, at `/<bot ID>/<workflow name>/`.** The workflow carries the
files (`activity` at publish) and its fetch handler serves the Activity's API, so its route and its
files share one name and one revision. That needs no rule for which of a bot's workflows owns its
Activity: the Portal's mapping picks one by its path. The path stays put across revisions; only
renaming or deleting the workflow moves it.

**Activities get their own hostname.** Activity code is agent-written HTML and JavaScript, and
since no header marks a request as Discord's, anyone can open its URL directly. On the platform's
own origin, that code would run beside the website's session cookie and the auth server's consent
pages, so a published Activity could act as whoever opened it. Routes avoid this with a `sandbox`
CSP, but a sandboxed page has an opaque origin, which the Embedded App SDK's messaging with
Discord's client can't be relied on to accept. So the dispatch Worker serves Activities on
`ACTIVITY_HOST` (staging: `staging-activities.textile.cx`) and nothing else there; its other paths
never answer on that host. The host is still same-site with `textile.cx`, so its pages can set
cookies for the parent domain, which would shadow the website's. So the website's session and
sign-in cookies are named with the `__Host-` prefix: browsers accept such a cookie only when it is
Secure, on `/`, and names no Domain, so no sibling host can set or shadow it
([cookie prefixes](https://httpwg.org/http-extensions/draft-ietf-httpbis-rfc6265bis.html#name-cookie-name-prefixes)).
A registrable domain of its own would also isolate the Activity host, at the cost of a second zone.

**Files ride on the user Worker as static assets.** Publishing stores them with the revision in
storage's D1, cut into row-sized parts as bundles are, so the lazy upload after a missing Worker
can rebuild it. The dispatch Worker uploads them with the script, with `run_worker_first: true`:
the runtime posts runs to its user Worker, and must never be answered with a file, so the runtime
hands GETs to `ASSETS` itself. `not_found_handling: single-page-application` serves `index.html` for
an unknown path, as an Activity's client-side routes need. Textile's limits are 200 files and 2 MiB
together: a publish carries them in one request of at most 4 MiB, as base64 where they aren't text.

`html_handling: auto-trailing-slash` redirects a directory asked for without its slash, `help` to
`help/`, so relative URLs on its `index.html` resolve inside it. The dispatch Worker asks the
user Worker with `redirect: 'manual'` and hands the redirect to the browser: followed internally,
the page would arrive at `help`, and its `main.js` would resolve to the Activity's root, which the
single-page fallback answers with HTML. The `Location` it hands over is always a path relative to
the one the browser asked for, with the query kept: `./help/` from `help`, and `../guide` from
`guide/` when `guide.html` is a page of its own. Discord's proxy serves the Activity at its own root, so a
relative `Location` resolves right there and on the Activity host alike, where an absolute
`/<bot ID>/<name>/help/` would point Discord's proxy below the mapping a second time. The bare root,
`/<bot ID>/<name>`, redirects to `/<bot ID>/<name>/` before anything else, for the same reason.

**Sign-in happens in the bot's `Bot` object.** `POST <Activity>/api/token` is answered by Textile,
matching Discord's starter code. The client secret is the bot's secret `DISCORD_CLIENT_SECRET`
(#143), which only the broker can open; the `Bot` object opens it, calls Discord, and answers
with the access token, its type, lifetime, and scope. The refresh token stays out: refreshing needs
the client secret, so the client can't use it. A missing secret answers 500, naming the secret to
set. The client ID is the bot's ID, which Textile treats as its application's ID throughout. The
name is reserved: publishing refuses a workflow that declares it, and the secret reads that bot
hosts and the broker share (`withSecrets`) refuse it whatever a revision declared, so a revision
published before the reservation reads nothing either.

**Every other `api/` request is signed in or runs nothing.** The dispatch Worker reads `Authorization:
Bearer <token>` and asks the `Bot` object who it belongs to. The object calls `GET /oauth2/@me`
rather than `/users/@me`: both name the user, but only the first names the application the token
was issued to, and a token from another app (which any app that user authorized holds) is
refused. That needs the `identify` scope. Without a user, the request gets 401 before it takes a
route slot or starts a run. The answer is kept for 60 seconds, or until the token expires if that
is sooner, and a refusal for 30 seconds, for at most 1,000 tokens per bot, keyed by the token's
SHA-256, so a busy Activity asks Discord about once a minute per player. A revoked token keeps
working for at most that minute.

**Calls to Discord are budgeted per bot.** Anyone who reaches the Activity host can make Textile
call Discord: a code to exchange, or a token it hasn't seen. Discord bans an egress address after
10,000 invalid requests in ten minutes, whichever bot sent them, and Workers share their egress
([invalid request limit](https://docs.discord.com/developers/topics/rate-limits#invalid-request-limit-aka-cloudflare-bans)).
So each bot's `Bot` object lets at most 8 OAuth2 calls wait on Discord at once and 120 start a
minute, exchanges and checks together, and refuses the rest with 503 and `Retry-After`, as it
does while Discord's own 429 says to wait (its `retry_after`, else its header). A throttled check
is a 503, never a 401, so a client retries a good token rather than signing its user out. One bot
under attack stops itself well short of the address-wide limit, and other bots keep their budgets.

**The route gets the user's ID, not their token.** The request reaches the fetch handler through
the route machinery, with its bounds, slots, and records, plus `x-textile-discord-user-id`, and
without `Authorization`. Every inbound route strips that header from what callers send, on bot
hosts and the dispatch Worker alike, so a handler can trust it whenever it is present. The token
stays out because the handler can't use it anyway: every `fetch` to `discord.com` from a user Worker
goes through the broker, which sends it as the bot. Handing it over would only put a credential
where logs and errors can catch it. An Activity that needs the user's own Discord data, such as
their guilds, calls Discord from its client, which Discord's CSP allows.

**Data is the bot's D1, as for any run.** An Activity's API runs its workflow's revision, so a
workflow published with `database: true` reads and writes `db` with the user ID as its key.

## Limits and follow-ups

- The budget is per bot, so many bots attacked at once still add up: 120 calls a minute each.
  A budget across bots would need one more Durable Object on every cache miss.
- A global 429 backs off only the bot that met it; each other bot backs off when it meets one.
- One hostname serves every bot's Activity, so Activities share an origin when opened directly.
  Inside Discord each runs on its own `discordsays.com` origin, where its tokens live.
- Production needs its own Activity host (`activities.textile.cx`) once production runs workflows
  on Workers for Platforms.
