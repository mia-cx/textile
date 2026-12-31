---
"@textile/auth-server": patch
"@textile/broker": patch
"@textile/server": patch
---

A rate limit too long to wait out now tells agents and workflows the right time to try again. A 30-second limit used to read as more than 8 hours, so a workflow's discord.js could wait that long before its next call.
