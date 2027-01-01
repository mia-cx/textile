# textile

Deploy a Discord bot to [Textile](https://textile.cx), which hosts it, from a terminal. You write plain
discord.js; Textile keeps the bot online and holds its token.

You need Node.js 24 or newer, a Discord bot, and access to a Textile, whose operator gives you its MCP
URL.

## Install

```sh
npm install -g @mia-cx/textile
```

## Deploy a bot

Sign in with Discord, and choose the bots you want to deploy:

```sh
textile login https://YOUR_RELAY_HOST/mcp
```

In a new folder, start a bot that answers when someone mentions it. The Application ID is on your
bot's page in the Discord Developer Portal:

```sh
textile init YOUR_APPLICATION_ID
npm install
```

Deploy it:

```sh
textile deploy
```

`textile dev` runs the bot on your own computer, with its live events. `textile --help` lists every
command, and [the docs](https://textile.cx/docs/cli) explain them, with environments, secrets, logs,
and rollbacks.

## License

[Mozilla Public License 2.0](./LICENSE). The source is at
[github.com/mia-cx/textile](https://github.com/mia-cx/textile), in `apps/cli` and `packages`. The
packages bundled into the command keep their own licenses, in
[THIRD_PARTY_NOTICES.txt](./THIRD_PARTY_NOTICES.txt).
