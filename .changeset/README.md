# Changesets

Run `pnpm changeset` in each PR that changes what an app ships, and commit the Markdown file it
writes. Pick the apps that ship the change:

- `@discord-mcp/auth-server`: the auth server Worker (`apps/auth`).
- `@discord-mcp/web`: the textile.cx site Worker (`apps/web`), docs included.
- `@discord-mcp/server`: the server image that central and bot hosts run (`apps/server`).

Libraries under `packages/` carry no versions of their own, so a library change names the apps
that ship it. Merging into `main` collects the notes into the `chore(release): version apps` PR,
and merging that PR deploys production. See [Releasing](../ops/production.md#releasing).

`@mia-cx/discord-catalog` is the one exception: it publishes to npm on its own, outside
Changesets. To release a catalog change, bump `version` in `packages/discord-catalog/package.json`
and push a `discord-catalog-v<version>` tag naming that version, which runs
`.github/workflows/npm-publish.yml`.
