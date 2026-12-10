---
"@textile/server": minor
"@textile/web": patch
---

Workflows serve many servers and are configured inside Discord. `defineSettings` from `textile` declares a feature's per-server settings once and generates its slash command, with `view`, `set` and `reset`, for members with Manage Server, re-checked when it runs; each server's settings are one KV key. A role setting takes only a role the member could give out themselves, and answers too long for one message come as a file. The new Building bots guide, also served over MCP at `discord://guides/building-bots`, tells agents how to design bots this way, and the MCP instructions and `discord_workflow_publish` point to it. Publishing source with Discord IDs written into it returns a warning in the result's `warnings`, pointing to settings; it never fails the publish.
