---
"@textile/auth-server": minor
"@textile/web": minor
---

A bot's dashboard page lists its recent workflow changes, saying who made each, whether by agent or dashboard, and lets its manager replace the bot's token after resetting it in the Developer Portal. Textile checks the new token with Discord as the bot's own, then stores it as an agent call with it would: a bot host brings the bot back online with it, and anyone who only had the old token loses access. The token never comes back to the page, and a token that belongs to another bot, or that Discord refuses, is refused with why.
