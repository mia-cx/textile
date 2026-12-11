---
"@textile/auth-server": minor
"@textile/web": minor
---

Signed-in people get a dashboard at `/dashboard` that lists the bots they brought to Textile, with each bot's name, avatar, ID, and whether Textile is running it or Discord refused its token, and a way to sign out. A bot is listed for whoever's agent called Textile with the token it has stored, so replacing a bot's token drops it from the dashboards of people who only had the old one, until their agent calls with the new token. The dashboard shows where the auth server is central too (`DASHBOARD=on`), and the header's pill becomes Dashboard there.
