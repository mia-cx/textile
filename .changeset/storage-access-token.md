---
"@textile/server": minor
"@textile/web": patch
---

Bot hosts can reach a storage Worker behind Cloudflare Access: set `STORAGE_ACCESS_CLIENT_ID` and `STORAGE_ACCESS_CLIENT_SECRET` to a service token, and every storage request carries it. The operating docs cover staging's storage Worker on Cloudflare.
