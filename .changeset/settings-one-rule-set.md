---
"@textile/server": patch
"@textile/dispatch": patch
---

A workflow that uses `defineSettings` now keeps what its features declare in its KV, under `textile:settings`, so Textile can show them outside Discord. Workflows already published do so on their next run, with nothing to publish again. If a workflow's KV is full, its run logs say so and the slash command keeps working.
