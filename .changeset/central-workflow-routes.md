---
"@textile/auth-server": minor
---

Central on the auth server also serves workflow routes, `/workflows/<bot ID>/<name>`: each request is read and bounded as the dispatch Worker reads it, then sent through the Tunnel to the bot host that owns the bot. Staging's central runs only on Cloudflare, with no Deployment on GKE.
