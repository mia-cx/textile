---
"@textile/auth-server": minor
---

Central on the auth server also serves workflow routes, `/workflows/<bot ID>/<name>`: each request is read and bounded as the dispatch Worker reads it, then sent through the Tunnel to the bot host that owns the bot. An error Cloudflare generates on the way to a bot host, marked by `cf-error-type` or `cf-error-origin`, a 530 from a disconnected Tunnel even in JSON, or any 5xx that isn't JSON, answers 503 with `Retry-After` on `/mcp`, `/voice`, and workflow routes. Staging's central runs only on Cloudflare, with no Deployment on GKE.
