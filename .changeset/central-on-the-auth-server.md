---
"@textile/auth-server": minor
"@textile/web": patch
---

With `BOT_HOSTS` set, the auth server is central too: it serves `/mcp`, its protected-resource metadata, `/voice`, and `/health/*`, records each agent call in storage through a `STORAGE` service binding, and forwards each request and voice socket through the Cloudflare Tunnel to the bot host that owns the bot. It runs with `global_fetch_strictly_public`, so those requests pass through Cloudflare Access; it never follows a bot host's redirect of a voice socket, and answers 503 with `Retry-After` when the Tunnel can't reach the pod. Without `BOT_HOSTS`, as in production, nothing changes. The `WAITLIST` database is now optional; without it, sign-in saves no emails. The staging site signs people in through an `AUTH` service binding to `textile-auth-staging`.
