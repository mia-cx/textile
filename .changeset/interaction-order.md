---
"@textile/server": minor
"@textile/web": patch
---

A workflow's button clicks, select menus, and modal submits run one after the other per guild, or per user outside guilds, so a double click on "buy" runs the second click once the first has finished. The order holds when another bot host's shard received them. They still never wait behind the guild's other events, nor for another workflow to compile, and slash commands and autocomplete run at once. An interaction that can't start within two seconds of its shard receiving it is skipped rather than answered too late. Interactions from a group DM now see their channel as a group DM. The docs cover answering components and modals, Components v2 messages, and registering commands users install, which work in DMs and in guilds the bot never joined.
