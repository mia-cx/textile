---
"@discord-mcp/auth-server": patch
"@discord-mcp/web": patch
"@discord-mcp/server": patch
---

When signing in on textile.cx doesn't finish, because Discord or the auth server failed after you authorized, the site now says so and offers to try again, instead of showing the plain sign-in page or a bare error. Workers Logs no longer keep sign-in codes from request URLs. A bot host that loses its database connection while waiting to migrate now reports it at startup instead of crashing, and a failed build of the isolate runtime is retried on the next run.
