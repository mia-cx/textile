# @textile/broker

## 0.3.0

### Minor Changes

- be8789d: A workflow sends messages to an agent on your computer only when its grants name that agent, as in `agents: ["helper"]`. Publishing, enabling and `textile deploy` show the grant. A message counts as yours only while the workflow handles one you sent, or your click. To keep a workflow that uses `agents`, publish it again with the grant and enable it.
- ed3c0c4: The key that protects stored bot tokens and workflow secrets can be changed while every bot stays online. `TOKEN_VAULT_KEY` takes several keys: the first encrypts, and all of them decrypt.
- 02324ac: A bot lists its slash commands and context menus in its code, in the Client's `commands` option, and enabling it registers them with Discord. Commands it no longer declares are removed, and so are all of them once the workflow is disabled or deleted. The bot's other commands stay. A GitHub repository needs `create_application_command` in what it may use before its deploys register any.
- 6862529: A GitHub repository can deploy its bot from Actions, with no Textile secret in GitHub. On the bot's new Deploys tab, choose the repository, its branch and workflow file, and the most it may use. A deploy that asks for more waits until someone runs it from the dashboard, and the bot's changes name the repository and commit.
- b88913a: An agent can act as a bot without holding its token. Its sign-in names the bots it may act as, and Textile uses the tokens it already stores. With one bot, calls need nothing more; with several, each tool call names its bot in `bot_id`. Discord is asked on every request whether the person still manages the bot, so leaving its team, or a Read-only role, ends the agent's access at once. Requests that send `X-Discord-Bot-Token` work as before.
- ab60eae: `textile dev` runs a project's workflows on your own computer, against the live events of your dev bot, and loads them again when you save. The bot's token and stored secrets stay on Textile, and the code gets only what its grants allow.
- bf2771b: A published workflow runs only as it was published. Publishing seals its code, grants, secrets, and use of the bot's database, and a revision that no longer matches its seal doesn't run. Workflows published before this keep running.
- 66c4a1f: The auth server can read and change a bot's settings in a server for someone with Manage Server there, checked with Discord through the bot on every request, and logs each change in the bot's activity. Signing in to the site now also asks Discord for `guilds`, to list those servers. Agents' sign-in is unchanged, and nobody is signed out.
- 8a3d5a3: Sign-in and bot token checks have limits of their own. A caller may make 60 sign-in requests a minute, and a person may have 30 bot tokens a minute checked that Discord hasn't accepted yet, over MCP, voice, a connected agent, and the site together. Past either, they get 429 and wait a minute. Tokens Discord already accepted don't count. When Discord refuses a bot's stored token, Textile asks about it once a minute at most, and a replaced token works at once.

### Patch Changes

- f0851a2: When you connect an agent, you choose which of your bots it may act as, and it never needs their tokens. The page lists the bots Discord says you own or manage through a team, and none is ticked until you tick it. To add another, paste its token once, without starting the sign-in over. The dashboard's Agents page shows the bots each agent may act as.
- adb655e: Every rate-limit answer Discord sends a bot now counts toward the guard that stops its calls before Discord blocks them. A call that waited out rate limits and then succeeded used to count for nothing, and one that failed counted once.
- 4129dd9: Bots take turns when their scheduled work falls due together, so every bot's work runs on time. Discord Activities have request limits of their own, as webhooks do. A package with an invalid archive fails its publish with an error that names it.
- 64a16c8: You can invite people to Textile. Invites on the dashboard has your link, for five people: whoever opens it and signs in with Discord is in at once. You can see how many invites you have left, and replace the link, which stops the old one.
  
  If you run Textile yourself with central and storage on Cloudflare, you can also make links with a name, a limit, and a last day, see who joined through each, and remove someone who did. Apply storage's migration first. `DISCORD_OAUTH_ALLOWED_USER_IDS` works as before.
- 4f30cf0: Scripts and workflows call Discord's API on `discord.com` only, where their grants and the bot's rate limits apply. Its other hosts are refused even when granted, except `cdn.discordapp.com` for files and `status.discord.com`.
- 82b95c7: A rate limit too long to wait out now tells agents and workflows the right time to try again. A 30-second limit used to read as more than 8 hours, so a workflow's discord.js could wait that long before its next call.
- a1adefd: Servers opens as fast with many bots on Textile as with a few. The bot hosts now say which servers each bot is in, from what Discord already tells them, so listing your servers asks Discord as no bot, and a server's page only as the bots in it. No list of anyone's servers is stored. When a bot can't be asked, the page says a server may be missing. One person can load these pages or save settings 60 times a minute.
- df2b6f3: Taking someone off the allowlist now ends the voice and agent sockets they have open too. Central writes its list to storage each minute. A connected agent's socket ends at the first message after that, and a voice socket within another minute. Bot hosts need no restart.
- 36b1c74: A workflow's first Discord call after its bot's token is replaced no longer fails.
- @textile/isolate@0.1.0

## 0.2.0

### Minor Changes

- 617caa9: You can message your bot and have the agent on your own computer answer in Discord, with any harness that speaks the Agent Client Protocol. `scripts/agent.mjs` starts the harness and connects it to the bot at `/agents/<name>`, a workflow hands it messages with `agents.connect(client, name)` from `textile`, and its permission questions come with buttons, or `--full-access` lets it act without asking. The agent takes messages only from the person who signed in, unless they allow others, and Textile stores none of them.

## 0.1.0

### Minor Changes

- c1f5402: From a workflow's page in the dashboard, its manager can run any kept revision, rolling back when it's older than the one running, disable it, and delete it. These go through the same deploy path as the MCP tools, so a revision whose upload fails is never enabled, and the page says why, in the tools' words, and which revision keeps running. The broker reads the bot's application with its stored token for the flags enabling checks, since a person brings no token.
- 1d78e7e: textile.cx runs the whole platform, as staging does. Central serves `/mcp`, `/voice`, and `/health/*` beside sign-in, workflows and scripts run as user Workers in a dispatch namespace of production's own, Discord Activities are served from activities.textile.cx, and the site offers the dashboard. A release deploys every Worker and the bot hosts on GKE from one commit.

### Patch Changes

- @textile/isolate@0.1.0
