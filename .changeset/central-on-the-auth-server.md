---
"@textile/auth-server": minor
---

With `BOT_HOSTS` set, the auth server is central too: it serves `/mcp`, its protected-resource metadata, `/voice`, and `/health/*`, records each agent call in storage through a `STORAGE` service binding, and forwards each request and voice socket through the Cloudflare Tunnel to the bot host that owns the bot. Without `BOT_HOSTS`, as in production, nothing changes. The `WAITLIST` database is now optional; without it, sign-in saves no emails.
