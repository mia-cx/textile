---
"@textile/server": minor
---

With `WORKFLOW_DISPATCH_URL` and `DISPATCH_SECRET`, bot hosts post workflows' Gateway events to the dispatch Worker on Cloudflare, which runs each as a Workers for Platforms user Worker and records it. They keep each guild's order and the interactions' fast path, and fire no schedules, which the dispatch Worker's cron trigger fires instead. Without the setting, nothing changes.
