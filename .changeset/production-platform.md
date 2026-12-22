---
"@textile/auth-server": minor
"@textile/web": minor
"@textile/server": minor
"@textile/broker": minor
"@textile/dispatch": minor
"@textile/bundler": minor
---

textile.cx runs the whole platform, as staging does. Central serves `/mcp`, `/voice`, and `/health/*` beside sign-in, workflows and scripts run as user Workers in a dispatch namespace of production's own, Discord Activities are served from activities.textile.cx, and the site offers the dashboard. A release deploys every Worker and the bot hosts on GKE from one commit.
