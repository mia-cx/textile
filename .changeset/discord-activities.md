---
"@textile/server": minor
---

Workflows can build a Discord Activity. A workflow published with `activity` files carries one: the dispatch Worker serves the files on its Activity host (`ACTIVITY_HOST`) at `/<bot ID>/<name>/`, the target of the Developer Portal's root URL mapping, which publishing shows. Textile answers the client's `/api/token` with the code exchange, using the bot's `DISCORD_CLIENT_SECRET` secret, and checks every other `/api/` request's access token with Discord before the workflow's fetch handler runs, which then gets the signed-in user's ID in `x-textile-discord-user-id` and uses the bot's database as any run does. Public routes drop that header from callers. `interaction.launchActivity()` answers a command with `LAUNCH_ACTIVITY`. Activities need workflows to run on Workers for Platforms; elsewhere, publishing one is refused.
