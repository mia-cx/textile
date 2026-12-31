---
"@textile/auth-server": minor
"@textile/broker": minor
"@textile/web": patch
---

The auth server can read and change a bot's settings in a server for someone with Manage Server there, checked with Discord through the bot on every request, and logs each change in the bot's activity. Signing in to the site now also asks Discord for `guilds`, to list those servers. Agents' sign-in is unchanged, and nobody is signed out.
