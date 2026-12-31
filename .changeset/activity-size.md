---
"@textile/server": patch
---

An Activity's files take at most 2 MiB together, the most one publish carries. The limit used to say 8 MiB, which failed with "Payload Too Large". The docs also say that schedules and webhooks run while a bot is offline.
