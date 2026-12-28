# @textile/bundler

## 0.1.0

### Minor Changes

- 3edf9c7: Publishing a workflow bundles it on the new bundling Worker (`apps/bundler`) when bot hosts have `BUNDLER_URL` and `BUNDLER_SECRET`, so bot hosts no longer install npm packages or run esbuild for it. Without them, bot hosts bundle in-process as before, with the same rules. Installs no longer run `npm`: packages come straight from the registry, each tarball checked against its integrity hash, up to 64 MB unpacked. An import built from a variable, like `require('./locales/' + name)`, now fails the publish with a clear error.
- 1d78e7e: textile.cx runs the whole platform, as staging does. Central serves `/mcp`, `/voice`, and `/health/*` beside sign-in, workflows and scripts run as user Workers in a dispatch namespace of production's own, Discord Activities are served from activities.textile.cx, and the site offers the dashboard. A release deploys every Worker and the bot hosts on GKE from one commit.
