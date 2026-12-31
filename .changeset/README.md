# Changesets

Run `pnpm changeset` in each PR that changes what an app ships, and commit the Markdown file it
writes. Pick the apps that ship the change:

- `@textile/auth-server`: central's Worker, the auth server included (`apps/auth`).
- `@textile/web`: the textile.cx site Worker (`apps/web`), docs included.
- `@textile/server`: the server image that bot hosts run (`apps/server`).
- `@textile/broker`: the broker Worker (`apps/broker`).
- `@textile/dispatch`: the dispatch Worker (`apps/dispatch`).
- `@textile/bundler`: the bundling Worker (`apps/bundler`).

Libraries under `packages/` carry no versions of their own, so a library change names the apps
that ship it. The storage Worker (`packages/storage`) is one of them: every release deploys it, and a
change to it names `@textile/server`. Merging into `main` collects the notes into the `chore(release): version apps` PR,
and merging that PR deploys production. See [Releasing](../ops/production.md#releasing).

`@mia-cx/discord-catalog` is the one exception: it publishes to npm on its own, outside
Changesets. To release a catalog change, bump `version` in `packages/discord-catalog/package.json`
and push a `discord-catalog-v<version>` tag naming that version, which runs
`.github/workflows/npm-publish.yml`.
