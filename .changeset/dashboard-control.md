---
"@textile/auth-server": minor
"@textile/web": minor
"@textile/broker": minor
---

From a workflow's page in the dashboard, its manager can run any kept revision, rolling back when it's older than the one running, disable it, and delete it. These go through the same deploy path as the MCP tools, so a revision whose upload fails is never enabled, and the page says why, in the tools' words, and which revision keeps running. The broker reads the bot's application with its stored token for the flags enabling checks, since a person brings no token.
