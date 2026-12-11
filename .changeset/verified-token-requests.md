---
"@textile/auth-server": patch
---

A token brought to the dashboard is checked with Discord before it's queued for a bot host, and an agent still calling with an old token no longer replaces it before a host takes it, so a reset token isn't lost to one Discord will refuse.
