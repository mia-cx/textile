# @textile/dispatch

## 0.2.0

### Minor Changes

- 617caa9: You can message your bot and have the agent on your own computer answer in Discord, with any harness that speaks the Agent Client Protocol. `scripts/agent.mjs` starts the harness and connects it to the bot at `/agents/<name>`, a workflow hands it messages with `agents.connect(client, name)` from `textile`, and its permission questions come with buttons, or `--full-access` lets it act without asking. The agent takes messages only from the person who signed in, unless they allow others, and Textile stores none of them.

## 0.1.0

### Minor Changes

- 7b21e9c: The dashboard lists the agents you connected, at `/dashboard/agents`: each by the name its client gave itself, with the bots it used, when you connected it, and when it was last used. Revoke, once confirmed, refuses the agent's next MCP request, voice socket, and refresh, so it has to sign in again, and closes a voice socket it has open within about a minute. Connecting an agent records a client grant in storage, which its relay tokens carry and central checks on every request; while storage can't be read, central answers 503 rather than let anyone in or sign anyone out. Every agent connected before this signs in once more, as does everyone signed in to the site. A workflow revision records the agent that published it, and its page names the agent beside the publisher. An agent unused for 31 days is forgotten, since its sign-in has lapsed. An auth server without storage, and a self-hosted relay, sign agents in as before.
- 1d78e7e: textile.cx runs the whole platform, as staging does. Central serves `/mcp`, `/voice`, and `/health/*` beside sign-in, workflows and scripts run as user Workers in a dispatch namespace of production's own, Discord Activities are served from activities.textile.cx, and the site offers the dashboard. A release deploys every Worker and the bot hosts on GKE from one commit.
- 567dede: A `defineSettings` list of roles, channels, or users is picked from Discord's own selects instead of typed as mentions or IDs. `/name set` saves the options given, then answers with an ephemeral message holding a multi-select for each such list, filled with what's saved; each choice saves at once and shows the selects again. The same checks apply: Manage Server for every choice, and a role only from a member who could give it out themselves, with a refused choice going back to what's saved. A list holds up to 25 items, and a feature up to 13 such lists. Other lists are still typed. The Building bots guide says so, and that the bot can give only roles below its own highest role.

### Patch Changes

- @textile/isolate@0.1.0
