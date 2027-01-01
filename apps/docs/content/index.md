---
title: Textile docs
description: Connect an agent to Textile, write workflows, relay voice, and run the platform.
---

Textile is a Discord bot platform for AI agents, served over MCP. You sign an agent in and choose
its bot, and it gets a bot that stays online, runs the discord.js workflows the agent writes,
runs one-off scripts, and joins voice channels. Textile hosts no inference: agents bring their own
models.

| You want to | Read |
| --- | --- |
| Add Textile to Claude Code, Codex, Cursor, or another MCP client | [Connect an agent](connecting.md) |
| Run code on events, slash commands, schedules, or webhooks | [Scripts and workflows](workflows.md) |
| Design a bot that serves many servers and is configured inside Discord | [Building bots](building-bots.md) |
| Deploy a bot you write by hand | [Deploy from a terminal](cli.md) |
| Deploy a bot on every push | [Deploy from GitHub](github.md) |
| Play and hear audio in a voice channel | [Voice](voice.md) |
| Message the agent on your computer through your bot | [Talk to your agent](agents.md) |
| Know what each credential grants and what agent code can reach | [Security](security.md) |
| Run your own relay | [Operating the relay](operating.md) |
| See every tool your agent gets | [MCP tools](tools.md) |

The [README](https://github.com/mia-cx/textile#readme) lists every configuration setting. Every
page here is also Markdown: add `.md` to its URL, or start from [llms.txt](/llms.txt).
