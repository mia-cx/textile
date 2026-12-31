---
"@textile/broker": patch
"@textile/server": patch
---

Every rate-limit answer Discord sends a bot now counts toward the guard that stops its calls before Discord blocks them. A call that waited out rate limits and then succeeded used to count for nothing, and one that failed counted once.
