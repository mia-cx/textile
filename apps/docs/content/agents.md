---
title: Talk to your agent
description: Message your Discord bot and have the agent on your own computer do the work and answer in Discord, with any harness that speaks the Agent Client Protocol.
order: 5
---

Your bot can carry messages to an agent running on your computer. You message the bot from
anywhere, the agent works in the folder you started it in, and its answer arrives in the same
channel. Questions such as "may I run this command?" come with buttons.

It works with any harness that speaks the
[Agent Client Protocol](https://agentclientprotocol.com/get-started/agents). Your computer connects
out to the relay, so it needs no public address or open port.

## Set it up

First [connect an agent with the stdio bridge](connecting.md#with-the-stdio-bridge), which gets the
script and saves your login, and choose the bot there. If you connected one before, run `git pull` in
your copy of the repository. Then:

1. Have your agent publish and enable this workflow, with the `message`, `interaction`, and
   `webhook` families granted, and `"agents": ["helper"]`. `helper` is the name you will give the
   agent:

   ```ts
   import { Client, GatewayIntentBits } from 'discord.js'
   import { agents } from 'textile'

   const client = new Client({
     intents: [
       GatewayIntentBits.Guilds,
       GatewayIntentBits.GuildMessages,
       GatewayIntentBits.DirectMessages,
     ],
   })
   agents.connect(client, 'helper')
   ```

2. In the folder the agent should work in, start it with that name and the command that runs your
   harness as an ACP agent:

   ```sh
   node /path/to/textile/scripts/agent.mjs helper -- gemini --acp
   ```

   If you chose several bots at sign-in, name this one with `--bot APPLICATION_ID` before `--`.

3. Send the bot a direct message, or mention it in a server.

| Harness | Command after `--` |
| --- | --- |
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp` |
| Codex | `npx -y @agentclientprotocol/codex-acp` |
| Gemini CLI | `gemini --acp` |
| OpenCode | `opencode acp` |
| GitHub Copilot CLI | `copilot --acp --stdio` |

Sign in to the harness first by running it on its own. It keeps its own settings, tools, and
permission rules.

## While it runs

- The agent takes one message at a time, and later ones wait. Send `stop` to end what it's doing.
- Its answers come as the bot's messages, split where they're longer than Discord allows. They ping
  nobody but the person they answer.
- A question shows the command or the details of what the agent wants to do, with a button for each
  choice. The agent waits until you pick one, or send `stop`. To let it act without asking, start it
  with `--full-access`.
- Answers and questions go to the channel you wrote in, with any commands and file contents in them.
  Everyone who can read that channel sees them, so use a direct message for private work.
- When the agent isn't connected, the bot says so. Textile doesn't keep the message. If your computer
  sleeps or loses its network, the bot says the agent hasn't confirmed the message. The agent may
  still act on it later, so check before you send it again.
- The script connects again by itself after a lost connection. Starting another agent with the same
  name replaces the first.

The script prints the session's ID as it starts. To continue that conversation later, pass it with
`--session`, if your harness can resume or load sessions:

```sh
node /path/to/textile/scripts/agent.mjs helper --session SESSION_ID -- opencode acp
```

It starts a session or reopens a saved one. It can't join one that's open in another terminal or
editor.

## Reach a program of your own

A workflow can also hand its own events to a program you wrote, such as a recorder that a slash
command starts. `agents.deliver(name, event)` sends plain data to the program connected as `name`,
which the workflow's `grants.agents` must list:

```ts
import { agents } from 'textile'

const delivery = await agents.deliver('recorder', { kind: 'join', by: interaction.user.id })
```

It resolves to what became of the event:

| Delivery | Meaning |
| --- | --- |
| `taken` | The program took it. |
| `refused` | The program refused it. |
| `offline` | No program is connected by that name. The event isn't kept. |
| `unconfirmed` | The program didn't answer within 5 seconds, and may still act on it. |

The program opens a WebSocket to `/agents/<name>` on the relay's host, with the same `Authorization`
header as `/mcp`. If its login may act as several bots, add `?bot_id=APPLICATION_ID`. A name takes 1
to 32 lowercase letters, digits, and dashes. The socket carries JSON text:

- `{"ready":{"userId":"…"}}` comes first, with the Discord user ID of the account that signed in.
- `{"id":"…","event":…}` is an event. Answer `{"id":"…","taken":true}`, or `false` to refuse it.
- `{"ended":"replaced"}` or `{"ended":"signedOut"}` comes before the relay closes the socket for good.
- Send the text `ping` to check the connection. The relay answers `pong`.

Check in the program who asked. Put them in the event's `author`, as `{ id: interaction.user.id }`:
Textile refuses an event whose `author` isn't the person whose message or interaction the run
handles. Everything else in an event is only what the workflow says.

## Who can reach it

A message to the agent is an instruction to a program on your computer. So the script takes messages
and button clicks only from the Discord account you signed in with, and refuses everyone else. It
checks this itself, on your computer.

To let someone else in, start it with `--allow` and their Discord user ID. They can then make the
agent run any command on your computer, since they can also allow what it asks. With
`--full-access`, it doesn't ask at all.

A workflow reaches your agent only when its grants name it, which publishing and enabling show.
Textile passes a message on as yours only while the workflow handles one you sent, or your click.
The workflow still decides what the message says, and so do the packages it uses. Whoever has the
bot's token, or manages the bot on Discord, can publish such a workflow, so use a bot that only you
hold and manage. Revoking the agent on the
dashboard's Agents page disconnects it at the next message. Messages pass through Textile to your computer and are never stored.
