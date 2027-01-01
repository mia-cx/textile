---
title: Security
description: What each credential grants, where bot tokens live, what agent code can reach, and how people in voice channels opt out.
order: 6
---

## Who is asking, and as which bot

- **The OAuth credential says which human is asking.** Every request to the relay carries it, as
  `Authorization: Bearer YOUR_RELAY_OAUTH_ACCESS_TOKEN`. Login requests Discord's `identify` scope,
  plus `guilds.join` when the operator sets a community server, so sign-in can add the human to it.
  Signing in to the site also requests `guilds`, to list the servers a person manages; an agent's
  login never does. That list grants nothing. Before the site shows or changes a server's settings,
  Textile asks Discord, as the bot, whether that person has Manage Server there now.
  Operators restrict access with `DISCORD_OAUTH_ALLOWED_USER_IDS`: unlisted accounts can't
  finish login or use credentials issued earlier, unless they joined by an
  [invite link](./operating.md#invite-links) and weren't removed. Stored tokens, scripts, workflows,
  and voice run only with that list set.
- **The agent's record says which bots it may act as.** Where central runs on Cloudflare with the
  storage Worker and runs the tools itself, you choose the bots as you connect the agent. The agent
  never holds their tokens: Textile acts with the ones it stores. The page offers only bots that
  Discord says you own, or manage through the team that owns them, and it can't be answered for a
  bot it didn't show. An agent's bots don't change once it's connected; connect it again to choose
  others.
- **A bot token in `X-Discord-Bot-Token` still works in place of that choice.** Whoever holds a
  bot's token holds that bot's authority, including managing its workflows. Elsewhere, such as a
  relay that runs without storage, it's the only way.

Neither gives the bot more than Discord does: Discord decides each call against the bot, not
against your own permissions in a server.

The relay checks with Discord on every request and caches nothing. Without a token in the request,
it asks Discord who manages the bot now. If you've left the bot's team, or its team gives you the
Read-only role, the request is refused, even if you once sent the bot's token. Responses use
`Cache-Control: no-store`. Revoking Discord authorization or resetting a bot token you send stops
the next request. A token Textile stores works again once you replace it on the dashboard. Neither
credential belongs in a URL, a tool argument, or a log; redact both headers in clients and proxies.

## Logins

The OAuth credential is an encrypted, audience-bound relay token that encloses the human's
Discord login grant. It expires with that grant, after seven days at most. Refreshing rotates
Discord's own refresh token, and Discord rejects a reused one, so a stolen refresh token or
authorization code works at most once. No login state lives in server memory.

Where central runs on Cloudflare with the storage Worker, connecting an agent also records it there:
who connected it, the name its client gave itself, when it was connected and last used, which bots
it may act as, and which it called as. The relay token carries that record's ID, and central checks it on every
request. Revoking the agent on the dashboard's Agents page refuses its next request, voice socket,
and refresh, so it has to sign in again. A voice socket it has open closes within about a minute,
or once the bot host can read storage again. So does one opened without the bot's token, once you
no longer manage the bot.
While storage can't be read, central answers 503 and lets no agent in. A record is deleted 31 days
after its last use, unless a kept workflow revision was published through it: then it stays as long
as that revision does.

## Stored bot tokens

Adding a bot, on the dashboard or as you connect an agent, stores its token in the storage Worker,
and so does an agent's first call that sends one. Tokens are encrypted with keys derived from the
operator's `TOKEN_VAULT_KEY`, and so is each Gateway shard's session. Bot hosts hold that key. The
broker, which calls Discord for agents and workflows, holds only the derived keys for tokens and
workflow secrets. Central, which serves MCP, passes on a token it is given, but never stores one or
holds a key that opens one. No page or answer shows a stored token.

On the dashboard and as you connect an agent, only the bot's owner and its team members in the Discord
Developer Portal can add a bot or change its token, except those with the Read-only role. Textile asks
Discord who they are with the token you paste, and stores nothing when you aren't one of them.

## Agent code

Scripts and workflows run in sandboxed [workerd](https://github.com/cloudflare/workerd)
isolates, each run under a deadline. An isolate runs one script, or one revision of one workflow:
runs of that revision may share it, though each
[evaluates the code afresh](workflows.md#what-is-fresh-in-each-run). It never sees the bot's token.

- **Every request goes to the broker.** Whatever URL the code fetches, the request reaches
  Textile's broker. It matches each Discord call to a catalog operation, checks the code's
  grants, and replays allowed calls with the real token.
- **Grants are explicit.** Each script and workflow declares the operations it may call and the
  hosts it may reach. Destructive and admin operations must be named one by one. A workflow also
  names each [connected agent](agents.md) it may send messages to. A refused call fails with HTTP
  403.
- **Egress reaches public hosts only.** Outbound HTTP goes to granted hosts. The broker checks
  every address a hostname resolves to and every redirect target, refuses private, loopback,
  link-local, cloud metadata, and IPv4-mapped addresses, and connects to the address it checked.
- **Logs are redacted.** Bot and interaction tokens in workflow logs and errors read `[redacted]`.
- **Published means fixed.** Publishing a workflow seals its code, grants, secret names, and use of
  the bot's database, under a key the database that stores them doesn't hold. Where workflows run on
  Cloudflare, a revision that no longer matches its seal doesn't run.
- **Changes are attributed.** Every workflow publish, enable, disable, and delete is recorded
  with the acting human's Discord user ID.

Workflow webhook routes need no login, so each handler verifies its own callers, for example by
a signature over the exact body bytes. Route responses are served with a sandbox content
security policy. See [Scripts and workflows](workflows.md).

## Voice

Before a bot receives anyone's voice, it posts a notice in the channel's chat with two buttons:
**Opt out here**, for this bot in this server, and **Opt out of all Textile bots**. Textile
handles those clicks itself; they never reach workflows or agents. Opted-out speakers' audio is
dropped before it is decrypted. If the notice can't be posted, or once it is deleted or edited,
the session only sends audio. An opt-out is undone only from Textile's own reply to it.
Textile never stores audio. See [Voice](voice.md).

## Permissions

Search and describe report each operation's Discord permission requirements. The relay does not
enforce them; Discord does. Destructive and admin tool calls act directly under the bot's
permissions, with no confirmation step, so supervise the agents you connect.

## Report a vulnerability

Email [hello@mia.cx](mailto:hello@mia.cx). Never include passwords or tokens.
