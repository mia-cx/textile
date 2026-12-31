---
"@textile/auth-server": minor
"@textile/web": minor
"@textile/broker": patch
"@textile/server": patch
---

You can invite people to Textile. Invites on the dashboard has your link, for five people: whoever opens it and signs in with Discord is in at once. You can see how many invites you have left, and replace the link, which stops the old one.

If you run Textile yourself with central and storage on Cloudflare, you can also make links with a name, a limit, and a last day, see who joined through each, and remove someone who did. Apply storage's migration first. `DISCORD_OAUTH_ALLOWED_USER_IDS` works as before.
