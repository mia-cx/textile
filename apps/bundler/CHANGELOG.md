# @textile/bundler

## 0.2.0

### Minor Changes

- ae672a0: discord.js's collectors, `awaitMessages`, `awaitReactions`, `awaitMessageComponent`, and `awaitModalSubmit` throw as soon as a workflow or script makes one, in an npm package too, instead of waiting for events that never come. The run's log says to handle the later event in its own listener. Publishing now warns about their names instead of refusing them, so a workflow with its own `archive.awaitMessages()` publishes.

### Patch Changes

- 4129dd9: Bots take turns when their scheduled work falls due together, so every bot's work runs on time. Discord Activities have request limits of their own, as webhooks do. A package with an invalid archive fails its publish with an error that names it.

## 0.1.0

### Minor Changes

- 3edf9c7: Publishing a workflow bundles it on the new bundling Worker (`apps/bundler`) when bot hosts have `BUNDLER_URL` and `BUNDLER_SECRET`, so bot hosts no longer install npm packages or run esbuild for it. Without them, bot hosts bundle in-process as before, with the same rules. Installs no longer run `npm`: packages come straight from the registry, each tarball checked against its integrity hash, up to 64 MB unpacked. An import built from a variable, like `require('./locales/' + name)`, now fails the publish with a clear error.
- 1d78e7e: textile.cx runs the whole platform, as staging does. Central serves `/mcp`, `/voice`, and `/health/*` beside sign-in, workflows and scripts run as user Workers in a dispatch namespace of production's own, Discord Activities are served from activities.textile.cx, and the site offers the dashboard. A release deploys every Worker and the bot hosts on GKE from one commit.
