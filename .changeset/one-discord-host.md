---
"@textile/broker": patch
"@textile/server": patch
---

Scripts and workflows call Discord's API on `discord.com` only, where their grants and the bot's rate limits apply. Its other hosts are refused even when granted, except `cdn.discordapp.com` for files and `status.discord.com`.
