---
"@textile/auth-server": minor
"@textile/web": minor
---

The dashboard opens each bot you manage at `/dashboard/<bot>`, listing its workflows with the revision running and what sets each off. Each workflow opens at `/dashboard/<bot>/<workflow>`, with its kept revisions, any revision's source and who published it, and its newest runs, each opening on its error and logs, with tokens and secrets redacted. The dashboard reads them through the same workflow manager the MCP tools use. A bot you don't manage, or a workflow that isn't there, is not found.
