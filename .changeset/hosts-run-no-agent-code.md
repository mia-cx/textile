---
"@textile/server": patch
"@textile/dispatch": patch
---

A bot host that has the dispatch Worker runs no agent code at all: a webhook that reaches the host is now served by the dispatch Worker too, and the host no longer downloads the workflows it hands over. Hosts without the dispatch Worker still run scripts and workflows themselves, so self-hosting needs no Workers for Platforms.
