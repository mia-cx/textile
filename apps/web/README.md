# @textile/web

`textile.cx`: the landing page, the docs, sign-in, and the terms and privacy policy, as one SvelteKit app on
Cloudflare Workers. [DESIGN.md](./DESIGN.md) covers the look.

## Run it

From the repository root, after `pnpm install`:

```sh
pnpm site:build                         # the docs (apps/docs), then this Worker with the docs under /docs
cp apps/web/.dev.vars.example apps/web/.dev.vars   # then fill it in
pnpm --filter @textile/web preview  # wrangler dev on the build, at http://localhost:8787
pnpm site:check                         # build, svelte-check both apps, and this app's tests
```

`pnpm --filter @textile/web dev` runs Vite with hot reload for the site's own pages, using `.dev.vars` and the docs
from the last `pnpm site:build`.

## Markdown for agents

Every page has a Markdown twin, at its URL plus `.md` (`/index.md` for `/`). A page's own URL answers with the twin too
when the request sends `Accept: text/markdown` or comes from an AI agent or command-line client
(`src/lib/server/negotiate.ts`); search crawlers always get HTML. HTML responses send `Vary: Accept, User-Agent` and
link their twin in a `Link` header and a `<link rel="alternate">`. Docs twins are the copies Svartz writes beside each
docs page; the site's own pages are rendered and converted (`src/lib/server/convert.ts`). `/llms.txt` lists every twin
and `/llms-full.txt` holds them all.

## Sign-in and access

People sign in through the auth server, Textile's OAuth server at `AUTH_URL`, as `scripts/login.mjs` does
(`src/lib/server/auth.ts`). On `textile.cx` that's the auth server Worker (`apps/auth`), on the same origin; on
staging, it's the same Worker as central. `/login` registers a client for this origin's `/auth/callback` and sends the
browser to the auth server's `/authorize` with S256 PKCE and the `mcp` scope and resource. The auth server signs the
person in with Discord, puts them on the waitlist, and checks its allowlist. `/auth/callback` redeems the code at
`/token` and keeps the access token in an AES-GCM encrypted, HttpOnly cookie, for seven days or until the token
expires; there is no database. `/access` points people the auth server let in at the connect docs. When it answers
`access_denied`, the page tells them they don't have access yet and where to follow progress (`COMMUNITY` in
`src/lib/site.ts`).

The site has no Discord application of its own. The only Discord redirect is the auth server's
`/auth/discord/callback`.

| Setting | Kind | Purpose |
| --- | --- | --- |
| `AUTH_URL` | var | The auth server's origin. Unset turns sign-in off. |
| `AUTH` | service | The auth server, which the site's `/register` and `/token` requests go through. Unset, they go out to `AUTH_URL`. |
| `DASHBOARD` | var | `on` offers the dashboard, whose API central serves through `AUTH`. |
| `SESSION_KEY` | secret | `openssl rand -base64 32`. Rotating it signs everyone out. |

On Cloudflare, set secrets with `pnpm --filter @textile/web exec wrangler secret put <NAME> --env production`. In
the container, every setting is an environment variable of the same name, except `AUTH_URL`, which the container
takes as `CENTRAL_URL` (see Deploy).

Only `https://textile.cx` is indexed. On any other origin, every page and Markdown twin sends `X-Robots-Tag: noindex`
and `robots.txt` disallows everything.

## Deploy

`textile.cx` is `env.production`, a custom domain with its `AUTH` service binding to the auth server's
`env.production`; `workers.dev` and preview URLs are off. Deploy the auth server first, by
[the steps in the operating guide](../docs/content/operating.md#the-auth-server-and-the-site-on-cloudflare).

`staging.textile.cx` is `env.staging`, a route that shares its hostname with central behind Cloudflare Access. Its
`AUTH` binding reaches central's Worker, `textile-auth-staging`, directly: a fetch to its own hostname would skip Worker
routes for the zone's origin. It still sends the Access service token from its `ACCESS_CLIENT_ID` and
`ACCESS_CLIENT_SECRET` secrets. CI deploys it when a push to `main` changes it.

The same build also runs in self-hosted workerd: `docker/web.Dockerfile` bundles the Worker with
`wrangler deploy --dry-run --env production` and serves it with `workerd/site.capnp` on port 8080, as a non-root user
that needs no writable filesystem. `workerd/assets.js` stands in for Cloudflare's static assets: it routes requests the
way Cloudflare does, serves `.html` and `index.html` files by their page paths, and applies `_headers`. Behind a proxy
that terminates TLS, the proxy's `X-Forwarded-Proto` makes the site's own URLs `https://`. Central is the auth server
there, so the container takes its origin as `CENTRAL_URL`, which becomes the Worker's `AUTH_URL`, and its `AUTH`
binding is the `central` service, which keeps `CENTRAL_URL`'s host and never goes through the ingress. It points at
`localhost:3000`, so the container needs `--external-addr central=<host:port>` with central's own address, or sign-in
answers 502. CI
publishes the image as `ghcr.io/mia-cx/textile/web`.
