---
"@textile/server": minor
"@textile/web": patch
---

Workflows can build a Discord Activity. A workflow published with `activity` files carries one: the dispatch Worker serves the files on its Activity host (`ACTIVITY_HOST`) at `/<bot ID>/<name>/`, the target of the Developer Portal's root URL mapping, which publishing shows. Textile answers the client's `/api/token` with the code exchange, using the bot's `DISCORD_CLIENT_SECRET` secret, which no workflow may declare, and checks every other `/api/` request's access token with Discord before the workflow's fetch handler runs, which then gets the signed-in user's ID in `x-textile-discord-user-id` and uses the bot's database as any run does. Each bot's calls to Discord for sign-in are budgeted; past the budget, or while Discord says to wait, requests get 503 with `Retry-After`. Public routes drop that header from callers. `interaction.launchActivity()` answers a command with `LAUNCH_ACTIVITY`. Activities need workflows to run on Workers for Platforms; elsewhere, publishing one is refused.

The website's session and sign-in cookies are now `__Host-textile_session` and `__Host-textile_oauth`, so no other host under the domain, such as the Activity host, can set or shadow them. Everyone signed in to the website signs in again once.
