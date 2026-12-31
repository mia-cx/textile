---
"@textile/dispatch": minor
---

A flood of webhooks can no longer slow other bots down. One caller may send 200 webhook requests in 10 seconds and then gets 429, and all callers together get 503 past 2,000, in each Cloudflare location.
