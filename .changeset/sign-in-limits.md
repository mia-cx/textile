---
"@textile/auth-server": minor
"@textile/broker": minor
"@textile/web": patch
---

Sign-in and bot token checks have limits of their own. A caller may make 60 sign-in requests a minute, and a person may have 30 bot tokens a minute checked that Discord hasn't accepted yet, over MCP, voice, a connected agent, and the site together. Past either, they get 429 and wait a minute. Tokens Discord already accepted don't count. When Discord refuses a bot's stored token, Textile asks about it once a minute at most, and a replaced token works at once.
