---
"@textile/server": patch
---

A bot whose token was reset while Discord was failing keeps the new token. A bot host's retry could put the old one back, which took the bot offline.
