---
"@textile/auth-server": minor
"@textile/broker": minor
"@textile/dispatch": minor
"@textile/server": minor
"@textile/web": minor
---

A bot lists its slash commands and context menus in its code, in the Client's `commands` option, and enabling it registers them with Discord. Commands it no longer declares are removed, and so are all of them once the workflow is disabled or deleted. The bot's other commands stay. A GitHub repository needs `create_application_command` in what it may use before its deploys register any.
