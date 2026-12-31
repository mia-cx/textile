---
"@textile/auth-server": minor
"@textile/broker": patch
"@textile/server": patch
---

Taking someone off the allowlist now ends the voice and agent sockets they have open too. Central writes its list to storage each minute. A connected agent's socket ends at the first message after that, and a voice socket within another minute. Bot hosts need no restart.
