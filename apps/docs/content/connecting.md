---
title: Connect an agent
description: Sign in with Discord, choose the bots your agent may act as, and add Textile to Claude Code, Codex, Devin, Cursor, or any MCP client.
order: 1
---

Get the relay's MCP URL from its operator, plus permission to use it.
Replace `https://YOUR_RELAY_HOST/mcp` below with that URL.

You sign in with Discord and choose which of your bots the agent may act as. Textile keeps the
bots' tokens, so your agent never holds one. You don't need to create an OAuth application.

There are two ways to connect. Use the URL if your client can sign in to an HTTP MCP server. Use the
[stdio bridge](#with-the-stdio-bridge) if it can't, or if several agents on one computer should
share one sign-in.

## With the URL

Add the MCP URL to your client as an HTTP server. In Claude Code:

```sh
claude mcp add --scope user --transport http textile https://YOUR_RELAY_HOST/mcp
```

Then have the client sign in; in Claude Code, run `/mcp` and pick `textile`. Your browser opens to
[choose the agent's bots](#choose-the-agents-bots).

## Choose the agent's bots

After you approve the Discord sign-in, Textile asks to connect the client by name.

1. Tick each bot the client may act as. The page lists the bots you own on Discord, and those you
   manage through the team that owns them.
2. If the bot isn't listed, paste its token from the
   [Discord Developer Portal](https://discord.com/developers/applications) and choose **Add bot**.
   You do this once per bot, here or on the dashboard, as its owner or a member of its team whose role
   isn't Read-only. Textile stores the token encrypted and brings the bot online.
3. Choose **Connect**.

A bot must already be in each Discord server you want it to work in.

With one bot, the agent's calls act as it. With several, the agent names the bot in each call, in
`bot_id`, and Textile tells it which bots it has. To give an agent other bots, sign it in again.

## With the stdio bridge

The bridge is a small script that your agent starts. It needs Node.js 24+.

### 1. Get the scripts

```sh
git clone https://github.com/mia-cx/textile.git
cd textile
TEXTILE_NODE="$(command -v node)"
TEXTILE_CLIENT="$(pwd)/scripts/client.mjs"
```

There is nothing to install or build. Keep this checkout at the same path after configuring agents.

### 2. Sign in with Discord

Run this on the machine with your browser, then [choose the bots](#choose-the-agents-bots):

```sh
node scripts/login.mjs https://YOUR_RELAY_HOST/mcp
```

It saves `~/.config/discord-mcp/login.json` with owner-only permissions. Keep that file private:
anyone who can read it can act as the bots you chose, until you revoke it on the dashboard's Agents
page. `--no-open` prints the browser URL without opening it.

Each machine needs its own sign-in. The bridge refreshes the login before it
expires, and a refresh revokes every other copy of that login file. For a
headless agent machine, sign in for it separately on your browser machine:

```sh
node scripts/login.mjs https://YOUR_RELAY_HOST/mcp --output ./remote-login.json
```

Move `remote-login.json` over SSH to `~/.config/discord-mcp/login.json` on that
machine, keeping owner-only permissions, and delete the local copy.

### 3. Register the bridge

Choose your agent. These commands store paths, not credentials, in its user config.
Run them in the same shell where you set `TEXTILE_NODE` and `TEXTILE_CLIENT`.

#### Claude Code

```sh
claude mcp add --scope user --transport stdio textile -- "$TEXTILE_NODE" "$TEXTILE_CLIENT"
claude mcp get textile
```

#### Codex

```sh
codex mcp add textile -- "$TEXTILE_NODE" "$TEXTILE_CLIENT"
codex mcp get textile
```

This uses the shared user configuration described in the
[official OpenAI documentation](https://learn.chatgpt.com/docs/extend/mcp).

#### Devin

```sh
devin mcp add --scope user textile -- "$TEXTILE_NODE" "$TEXTILE_CLIENT"
devin mcp get textile
```

#### Cursor and other stdio MCP clients

Print the two absolute paths:

```sh
printf '%s\n' "$TEXTILE_NODE" "$TEXTILE_CLIENT"
```

For Cursor, merge this entry into `~/.cursor/mcp.json`, preserving other servers.
Replace the example paths with the printed values:

```json
{
  "mcpServers": {
    "textile": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/textile/scripts/client.mjs"]
    }
  }
}
```

Other stdio clients use the same command and argument. The bridge reads the login on every request.
`DISCORD_MCP_CONFIG_DIR` can select another private credential directory.

## Reconnect and verify

Start a new agent session or reconnect its MCP servers. In T3 Code, use
**Restart agent session** in the command palette, then send a new message.

Ask the agent to list the Discord servers its bot can access. It should discover
tools including `discord_api_search` and `discord_api_read`, and complete
the read through the relay. With the bridge, another agent under the same OS account needs no
sign-in of its own; the bridges share the login and take turns refreshing it.

## Renew or troubleshoot

- Expired or revoked login: sign in again. With the bridge, run the login command with `--replace`.
  A login renews while you use it. It lapses after 30 days unused,
  when you revoke the app in Discord, when you revoke the agent on the dashboard's Agents page,
  or when another machine refreshed a copy of it.
- `access_denied`, or a message that your Discord account has no access: open an invite link and sign
  in there, or ask the operator. Signing in again without one doesn't give you access.
- The client may not act as a bot, or as any bot: sign it in again and tick the bot.
- Discord doesn't name you as the bot's owner or on its team: ask the bot's owner to add you to the
  team that owns it in the Developer Portal, with a role other than Read-only.
- Discord refuses the bot's token: paste its new token on the bot's Settings page on the dashboard.
- No tools: check the URL, or both absolute paths of the bridge, and reconnect the agent.
  Client-specific tool approval may also be required.

## With a bot token

Some relays don't store bots, such as one that runs as a single process. There, and for a bot whose
token you hold but that you don't manage on Discord, each request carries the bot's token instead.

For the bridge, create a private file outside the checkout:

```sh
mkdir -p "$HOME/.config/discord-mcp"
chmod 700 "$HOME/.config/discord-mcp"
touch "$HOME/.config/discord-mcp/bot.env"
chmod 600 "$HOME/.config/discord-mcp/bot.env"
```

Open `~/.config/discord-mcp/bot.env` in a text editor and add one line, with the raw token, without
quotes or a `Bot ` prefix:

```dotenv
DISCORD_BOT_TOKEN=YOUR_BOT_TOKEN
```

While that file is there, the bridge acts as its bot, whichever bots you chose at sign-in. If you
connected before you could choose bots, sign in again with `--replace`, choose them, then delete
`bot.env`.

An HTTP client sends the token as `X-Discord-Bot-Token` on every request, beside its OAuth
credential. Use the client's private secret mechanism; don't paste tokens into config files,
command arguments, or URLs.
