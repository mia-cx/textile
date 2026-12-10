---
"@textile/auth-server": minor
"@textile/server": patch
---

With `TOOLS_ON_WORKER` set to `all`, central on the auth server answers every MCP message itself except a voice tool's call, which still goes to the bot host that owns the bot. Scripts compile on the bundling Worker and run on the dispatch Worker as the bot token the agent's call was checked with, and never as another: until storage holds that token, the script's Discord calls answer 503 and can be retried. Each bot runs one script and one publish probe at a time, in turns its broker object keeps, as a bot host does. Workflow tools publish, enable, and manage workflows through storage, probe them on the dispatch Worker, and ask the broker to seal secrets. The setting needs the `BUNDLER` and `DISPATCH` service bindings with `BUNDLER_SECRET` and `DISPATCH_SECRET`; `ACTIVITY_HOST` is optional. The voice tool definitions moved to `@textile/bot-host/voice-tools`, so the Worker lists them too; bot hosts behave as before.
