---
title: Deploy from a terminal
description: Deploy a Discord bot you write by hand with the textile command, from a project with several files, npm packages, and a textile.toml.
order: 3.5
---

The `textile` command deploys a bot from your own project, without an agent. Your code is the same
discord.js code an agent publishes; [Scripts and workflows](workflows.md) covers what it can do.

You need Node.js 24+, a Discord bot, the relay's MCP URL, and permission to use the relay. Ask its
operator for the last two.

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

Your browser opens to sign in with Discord. Then
[tick each bot](connecting.md#choose-the-agents-bots) you want to deploy to, or add it there.

The login is saved in `~/.config/discord-mcp/login.json`, which the scripts in
[Connect an agent](connecting.md) share. If they're signed in on this computer with the same bots,
skip this step. To choose other bots, sign in again with `--replace`.

Some relays [need your bot's token](connecting.md#with-a-bot-token) as well. Give it to the command
in the `DISCORD_BOT_TOKEN` environment variable, or save it in `~/.config/discord-mcp/bot.env`. The
variable wins when both are set. A saved token is used only for its own bot.

## 3. Start your bot

In a new folder, or the project you have:

```sh
textile init YOUR_APPLICATION_ID
npm install
```

The Application ID is on your bot's page in the Discord Developer Portal. `init` writes a small bot
that answers when someone mentions it, and keeps every file you already have. It also writes
`textile.toml`, which describes your bot:

```toml
application_id = "123456789012345678"

[workflows.hello]
main = "src/hello.ts"
grants = { families = ["message"] }
```

Each `[workflows.<name>]` is one workflow:

| Setting | What it holds |
| --- | --- |
| `main` | The workflow's entry file. It can import your project's other files. |
| `grants` | What it may do: `families`, `operations`, `hosts`, and `agents`, as [Grants](workflows.md#grants) explains. |
| `secrets` | The names of the [secrets](workflows.md#secrets) it reads, as in `["WEBHOOK_SECRET"]`. [Set their values](#secrets) before you deploy. |
| `database` | `true` when it uses the bot's [database](workflows.md#database). |

Events, schedules, slash commands, and routes aren't listed: Textile finds them in your code.

## 4. Deploy

```sh
textile deploy
```

It publishes every workflow in `textile.toml`, then enables them:

```text
Deploying to application 123456789012345678
Published hello, revision 1
hello asks for new grants:
  families: message
Enable with these grants? (y/N) y
Enabled hello, revision 1
```

Mention your bot in a server it's in, and it answers.

- If one workflow can't be published, none is enabled, and what ran before keeps running.
- It asks only when a workflow gets grants that its running revision lacks. `--yes` allows them
  without asking, as a script must.
- A workflow you remove from `textile.toml` keeps running, and `deploy` names it. Disable it on the
  dashboard, or have an agent do it.
- Deploying registers the slash commands in your Client's `commands` option, and prints them, as in
  `Commands to register: /shop`. [Slash commands and context
  menus](workflows.md#slash-commands-and-context-menus) says how.
- It enables workflows in the order `textile.toml` lists them. To move a command from one workflow to
  another, list the one that gives it up first.

## Environments

To try a change before people see it, deploy it to another bot first. Make a Discord application for
each environment, and name it in `textile.toml`:

```toml
application_id = "123456789012345678"

[env.dev]
application_id = "234567890123456789"

[env.staging]
application_id = "345678901234567890"
```

Then add `--env` to `deploy`, `logs`, `rollback`, or `secret set`:

```sh
textile deploy --env dev
```

```text
Deploying to application 234567890123456789, environment dev
```

Every environment runs the same workflows. Secrets, stored values, and the database belong to a bot,
so each environment has its own: set a secret once for each. Sign in with all of these bots ticked.

Without `--env`, a command acts on the `application_id` at the top. Leave that one out, and a command
without `--env` stops and names the environments, so nobody deploys to production by accident.

## Run it on your computer

`textile dev` runs your workflows on your own computer, with the live events of your dev bot. Save a
file, and the next event runs the new code.

It needs all of Textile. Build it once, in the folder you cloned, and again after you update it:

```sh
npx pnpm install
npx pnpm build
```

Add `[env.dev]` to `textile.toml`, as [Environments](#environments) shows. Then, in your project:

```sh
textile dev
```

```text
Deploying to application 234567890123456789, environment dev
Published hello, revision 1
Enabled hello, revision 1
Loaded hello
Running on this computer. Save a file to load it again, or press Ctrl-C to stop.
hello: MESSAGE_CREATE completed in 212 ms
```

It deploys once when it starts, and again when you change what your bot listens for, its commands, or anything in
`textile.toml`. Other changes stay on your computer. After you stop it, or while your computer is
offline, the bot runs what was last deployed.

Your code has the grants in `textile.toml`, as when it's deployed, and never your bot's token. Two
things are your computer's own:

- **Secrets** come from a file named `.env.dev` in your project, with a line such as
  `WEATHER_API_KEY=your-key` for each. A deploy still needs them [set on the bot](#secrets) too.
- **The database** is a new, empty one in the `.textile` folder.

Keep both out of git: add `.env*` and `.textile` to `.gitignore`, which `textile init` does for a new
project. Stored values (`kv`) are the dev bot's.

For another environment's bot, use `textile dev --env staging`. One computer at a time runs a
workflow, and starting it on a second one stops the first.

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
textile logs hello      # one workflow
textile logs --failed   # only runs that failed
```

It shows the 20 most recent runs, the newest last: what each ran for, how it ended, and what it
logged. Runs stay readable for seven days. One that says `local code` ran on someone's computer with
[`textile dev`](#run-it-on-your-computer), so its code can differ from that revision's.

## Roll back

```sh
textile rollback hello      # the revision that ran before
textile rollback hello 3    # revision 3
```

The next `textile deploy` publishes your code again, so fix it before you deploy.

## Types

`init` also writes a `textile-types` folder, which tells your editor and `tsc` about the `textile`
module, the Client's `schedules` and `commands` options, and the `schedule` event. TypeScript finds it by itself
unless your `tsconfig.json` has an `include` or `files` that leaves the folder out. Commit it with
your code. In a project you had already, install the packages it needs:

```sh
npm install --save-dev typescript @types/node discord.js
```

`secrets.get` takes only the names in `textile.toml`, so write the types again when you change them
there, and after you update the command:

```sh
textile types
```

## npm packages

List the packages your workflows import under `dependencies` in `package.json`, and install them with
npm. `deploy` sends the versions in `package-lock.json`, only for packages a workflow imports, so
development tools stay out. It can't read the lockfiles of pnpm, Yarn, or Bun.

Textile provides `discord.js` and `textile` itself, whatever version your project installs.
