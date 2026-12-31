---
"@textile/web": minor
---

Connecting an agent no longer asks for a bot's token. A client that can sign in to an HTTP MCP server needs only the MCP URL, and the scripts need only the login: a saved `bot.env` still works, and isn't needed once you choose the bots at sign-in. `scripts/agent.mjs` takes `--bot` to pick one of several. The sign-in helper now waits 15 minutes, long enough to make a bot on the way.
