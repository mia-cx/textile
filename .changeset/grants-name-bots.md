---
"@textile/auth-server": minor
"@textile/broker": minor
"@textile/server": minor
---

An agent can act as a bot without holding its token. Its sign-in names the bots it may act as, and Textile uses the tokens it already stores. With one bot, calls need nothing more; with several, each tool call names its bot in `bot_id`. Discord is asked on every request whether the person still manages the bot, so leaving its team, or a Read-only role, ends the agent's access at once. Requests that send `X-Discord-Bot-Token` work as before. Nobody can choose bots at sign-in yet, so no agent can leave the token out until that ships.
