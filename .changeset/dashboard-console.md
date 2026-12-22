---
"@textile/auth-server": minor
"@textile/web": minor
---

The dashboard is a hosting console. It has a bar of its own with a bot switcher, and each bot has tabs for its overview, runs, database, secrets, activity, and settings. The overview shows how many workflows run, how many of the newest runs failed, and the newest runs across every workflow, which the dashboard's API now returns with each bot. A workflow's page shows its revisions beside their source, and the database page its tables beside their rows. On a phone, tables become stacked rows and nothing scrolls sideways. Signing in goes straight to the dashboard where the site has one, in place of the page that said you have access.
