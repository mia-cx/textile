---
"@textile/auth-server": minor
"@textile/web": minor
---

The dashboard lists a bot for whoever Discord names as managing it, as well as for whoever's agent called with its token: its application's owner, or the owner and members of the team that owns it. Admin and Developer members can change it; Read-only members can only look, so the dashboard shows them every page without a control that changes anything, and refuses their changes, database writes included. The team is read from Discord with the bot's stored token, again once it's ten minutes old, both when an agent calls and when someone opens the bot, so a person who leaves the team loses access within ten minutes.
