---
"@textile/server": patch
"@textile/dispatch": patch
---

Every workflow run starts afresh, even where Cloudflare reuses the isolate or two runs overlap: your source, its npm packages, and your Clients with their caches are new each time. Before, a second `guildCreate` for the same server could be lost, and an event could see a voice state left by an earlier one. `globalThis`, `discord.js`, `textile`, and Node's own modules may still be shared by runs, so store nothing on them. A run takes about 0.3 ms more CPU time, and more with large packages.
