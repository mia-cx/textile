# @textile/broker

## 0.2.0

### Minor Changes

- 617caa9: You can message your bot and have the agent on your own computer answer in Discord, with any harness that speaks the Agent Client Protocol. `scripts/agent.mjs` starts the harness and connects it to the bot at `/agents/<name>`, a workflow hands it messages with `agents.connect(client, name)` from `textile`, and its permission questions come with buttons, or `--full-access` lets it act without asking. The agent takes messages only from the person who signed in, unless they allow others, and Textile stores none of them.

## 0.1.0

### Minor Changes

- c1f5402: From a workflow's page in the dashboard, its manager can run any kept revision, rolling back when it's older than the one running, disable it, and delete it. These go through the same deploy path as the MCP tools, so a revision whose upload fails is never enabled, and the page says why, in the tools' words, and which revision keeps running. The broker reads the bot's application with its stored token for the flags enabling checks, since a person brings no token.
- 1d78e7e: textile.cx runs the whole platform, as staging does. Central serves `/mcp`, `/voice`, and `/health/*` beside sign-in, workflows and scripts run as user Workers in a dispatch namespace of production's own, Discord Activities are served from activities.textile.cx, and the site offers the dashboard. A release deploys every Worker and the bot hosts on GKE from one commit.

### Patch Changes

- @textile/isolate@0.1.0
