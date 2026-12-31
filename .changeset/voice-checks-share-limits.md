---
"@textile/server": patch
---

An agent that keeps reopening its voice socket no longer pushes its bot past Discord's rate limits. Each socket's token check now counts with the bot's other token checks on its bot host, and stops once Discord keeps refusing them.
