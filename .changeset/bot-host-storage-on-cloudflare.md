---
"@discord-mcp/server": minor
---

Bot hosts keep their state in a storage Worker on Cloudflare instead of Postgres: leases and Gateway sessions in a Durable Object, and bots, workflows, KV, runs and voice opt-outs in D1. Set `STORAGE_URL` and `STORAGE_SECRET` in place of `DATABASE_URL`. A Gateway session saved under a lease hold that has since ended no longer overwrites the one saved after it.
