---
"@textile/auth-server": minor
"@textile/web": minor
---

A bot's dashboard page lists its recent workflow changes, saying who made each, and lets its manager replace the bot's token after resetting it in the Developer Portal. The bot list can add a bot by its token too. Holding a bot's token is managing it, so either takes a token from anyone signed in: Textile checks it with Discord as its bot's own, then stores it as an agent call with it would, so a bot host brings the bot online with it, the person manages the bot, and anyone who only had an old token loses access. The token never comes back to the page, and a token for another bot, or one Discord refuses, is refused with why.
