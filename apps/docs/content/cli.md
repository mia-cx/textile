---
title: Deploy from a terminal
description: Deploy a Discord bot you write by hand with the textile command, from a project with several files, npm packages, and a textile.toml.
order: 3.5
---

The `textile` command deploys a bot from your own project, without an agent. Your code is the same
discord.js code an agent publishes; [Scripts and workflows](workflows.md) covers what it can do.

You need Node.js 24+, your Discord bot token, the relay's MCP URL, and permission to use the relay.
Ask its operator for the last two.

## 1. Get the command

```sh
git clone https://github.com/mia-cx/textile.git
cd textile
npx pnpm install --filter ./apps/cli
alias textile="node $(pwd)/apps/cli/src/bin.ts"
```

The alias lasts until you close the terminal. Add it to your shell's profile to keep it.

## 2. Sign in

```sh
textile login https://YOUR_RELAY_HOST/mcp
```

Your browser opens to sign in with Discord. The login is saved in
`~/.config/discord-mcp/login.json`, which the scripts in [Connect an agent](connecting.md) share, so
skip this step if you connected an agent on this computer.

Give the command your bot token in the `DISCORD_BOT_TOKEN` environment variable, or
[save it](connecting.md#2-save-your-bot-token-privately) in `~/.config/discord-mcp/bot.env`. The
variable wins when both are set.

## 3. Describe your bot

Put a `textile.toml` in your project's folder, beside `package.json`:

```toml
application_id = "123456789012345678"

[workflows.welcome]
main = "src/welcome.ts"
grants = { families = ["channel", "message"] }
```

`application_id` is the Application ID on your bot's page in the Discord Developer Portal. Each
`[workflows.<name>]` is one workflow:

| Setting | What it holds |
| --- | --- |
| `main` | The workflow's entry file. It can import your project's other files. |
| `grants` | What it may do: `families`, `operations`, and `hosts`, as [Grants](workflows.md#grants) explains. |
| `secrets` | The names of the [secrets](workflows.md#secrets) it reads, as in `["WEBHOOK_SECRET"]`. [Set their values](#secrets) before you deploy. |
| `database` | `true` when it uses the bot's [database](workflows.md#database). |

Events, schedules, and routes aren't listed: Textile finds them in your code.

## 4. Deploy

```sh
textile deploy
```

It publishes every workflow in `textile.toml`, then enables them:

```text
Deploying to Welcome Bot (123456789012345678)
Published welcome, revision 1
welcome asks for new grants:
  families: channel, message
Enable with these grants? (y/N) y
Enabled welcome, revision 1
```

- If one workflow can't be published, none is enabled, and what ran before keeps running.
- It asks only when a workflow gets grants that its running revision lacks. `--yes` allows them
  without asking, as a script must.
- A workflow you remove from `textile.toml` keeps running, and `deploy` names it. Disable it on the
  dashboard, or have an agent do it.
- Deploying doesn't register slash commands. Register them with a script of your own that uses your
  bot token, as for any discord.js bot, or have an agent
  [do it](building-bots.md#register-the-command).

## Secrets

```sh
textile secret set WEATHER_API_KEY
```

It asks for the value and doesn't show what you type. From a file, it's
`textile secret set WEATHER_API_KEY < key.txt`. Never type the value into the command itself: your
shell would keep it. List the name under the workflow's `secrets` in `textile.toml`, and set it
before you deploy. A new value takes effect on the next run.

## Logs

```sh
textile logs            # every workflow
textile logs welcome    # one workflow
textile logs --failed   # only runs that failed
```

It shows the 20 most recent runs, the newest last: what each ran for, how it ended, and what it
logged. Runs stay readable for seven days.

## Roll back

```sh
textile rollback welcome      # the revision that ran before
textile rollback welcome 3    # revision 3
```

The next `textile deploy` publishes your code again, so fix it before you deploy.

## Types

```sh
npm install --save-dev typescript @types/node discord.js
textile types
```

This writes a `textile-types` folder, which tells your editor and `tsc` about the `textile` module,
the Client's `schedules` option, and the `schedule` event. TypeScript finds it by itself unless your
`tsconfig.json` has an `include` or `files` that leaves the folder out. Commit it with your code.

`secrets.get` takes only the names in `textile.toml`, so run `textile types` again when you change
them there, and after you update the command.

## npm packages

List the packages your workflows import under `dependencies` in `package.json`, and install them with
npm. `deploy` sends the versions in `package-lock.json`, only for packages a workflow imports, so
development tools stay out. It can't read the lockfiles of pnpm, Yarn, or Bun.

Textile provides `discord.js` and `textile` itself, whatever version your project installs.
