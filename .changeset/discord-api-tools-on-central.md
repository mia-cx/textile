---
"@textile/auth-server": minor
---

With `TOOLS_ON_WORKER` set to `api`, central on the auth server runs the Discord API tools itself: a `tools/call` for one of them runs in the Worker, which checks the agent's bot token with Discord and makes every call through the broker's `Bot` object for that bot, on the rate limiter its workflows share. Request bodies are checked with validators compiled at build time. Every other MCP message still goes to the bot host that owns the bot. The Worker binds the broker's `Bot` class as `BOT`, so the broker deploys first.
