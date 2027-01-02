# @textile/dispatch

## 0.3.0

### Minor Changes

- be8789d: A workflow sends messages to an agent on your computer only when its grants name that agent, as in `agents: ["helper"]`. Publishing, enabling and `textile deploy` show the grant. A message counts as yours only while the workflow handles one you sent, or your click. To keep a workflow that uses `agents`, publish it again with the grant and enable it.
- ae672a0: discord.js's collectors, `awaitMessages`, `awaitReactions`, `awaitMessageComponent`, and `awaitModalSubmit` throw as soon as a workflow or script makes one, in an npm package too, instead of waiting for events that never come. The run's log says to handle the later event in its own listener. Publishing now warns about their names instead of refusing them, so a workflow with its own `archive.awaitMessages()` publishes.
- 02324ac: A bot lists its slash commands and context menus in its code, in the Client's `commands` option, and enabling it registers them with Discord. Commands it no longer declares are removed, and so are all of them once the workflow is disabled or deleted. The bot's other commands stay. A GitHub repository needs `create_application_command` in what it may use before its deploys register any.
- ab60eae: `textile dev` runs a project's workflows on your own computer, against the live events of your dev bot, and loads them again when you save. The bot's token and stored secrets stay on Textile, and the code gets only what its grants allow.
- bf2771b: A published workflow runs only as it was published. Publishing seals its code, grants, secrets, and use of the bot's database, and a revision that no longer matches its seal doesn't run. Workflows published before this keep running.
- 4a4839d: An app can record a voice channel with correct timing: `codec=opus-rtp` on `/voice` sends each packet with its RTP header and when it arrived. A workflow can hand its own events to a program on your computer with `agents.deliver(name, event)` from `textile`.
- 31fc115: A flood of webhooks can no longer slow other bots down. One caller may send 200 webhook requests in 10 seconds and then gets 429, and all callers together get 503 past 2,000, in each Cloudflare location.

### Patch Changes

- 4129dd9: Bots take turns when their scheduled work falls due together, so every bot's work runs on time. Discord Activities have request limits of their own, as webhooks do. A package with an invalid archive fails its publish with an error that names it.
- 09d629b: Every workflow run starts afresh, even where Cloudflare reuses the isolate or two runs overlap: your source, its npm packages, and your Clients with their caches are new each time. Before, a second `guildCreate` for the same server could be lost, and an event could see a voice state left by an earlier one. `globalThis`, `discord.js`, `textile`, and Node's own modules may still be shared by runs, so store nothing on them. A run takes about 0.3 ms more CPU time, and more with large packages.
- 10f62ff: A bot host that has the dispatch Worker runs no agent code at all: a webhook that reaches the host is now served by the dispatch Worker too, and the host no longer downloads the workflows it hands over. Hosts without the dispatch Worker still run scripts and workflows themselves, so self-hosting needs no Workers for Platforms.
- 09a1e41: Publishing a workflow now stores the features it declares with `defineSettings` with its revision, so Textile can show them outside Discord. Publish a workflow once more to have its features stored; until then it runs and answers its slash commands as before.
- ea06932: Events in threads reach workflows with a thread, not a text channel. Bot hosts now send the type of an event's channel, even to a workflow without the `Guilds` intent, so a reaction's `message.channel.isThread()` is right. When the bot host doesn't know the type yet, the channel is partial, and fetching it gives the right kind of channel.
- 20928f1: A scheduled run is no longer lost when Discord can't be reached, or the bot goes offline, just as it falls due. And enabling a workflow that was deleted and published again under the same name meanwhile is refused, rather than enabling the new one unchecked.
- 34eee3e: Updating a workflow no longer drops events or scheduled work that were waiting their turn: they run on the new revision, and runs that had started finish. Enabling a revision that has just been deleted is refused, and the one that runs keeps running.
- @textile/isolate@0.1.0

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
