---
"@textile/auth-server": patch
---

A reset token, brought to the dashboard or by an agent, is queued for a bot host only once Discord accepts it, and a call still holding the old token no longer replaces it before a host takes it, so a reset token isn't lost to one Discord refuses. A call central runs itself is recorded only after its token is checked, so a refused token queues nothing.
