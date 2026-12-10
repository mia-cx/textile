---
"@textile/server": minor
"@textile/web": patch
---

Central records each agent call in the storage Worker instead of relying on a bot host to keep the bot online, and the storage Worker pushes every change to which bots are online, and with what intents and presence, to every bot host. Give central `STORAGE_URL` and `STORAGE_SECRET` (and the Access service token, where Access guards storage). Apply storage migration `0002_bot_requests.sql` before deploying.
