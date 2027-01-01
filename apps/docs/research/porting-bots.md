---
title: Porting discord.js bots
description: What stops an existing discord.js bot from running on Textile, measured on 218 public bots, and a proposal for a CLI command that ports one.
---

Textile runs plain discord.js, yet hardly any existing bot runs on it as it is. What stops them is
mostly the code around discord.js: loading commands from folders, reading `.env`, and registering
slash commands. This study measures each blocker and proposes `textile port`.

## Method

On 2027-01-01, GitHub's search listed 660 public JavaScript and TypeScript repositories tagged as
discord.js bots and pushed since June 2025. Of a random 300, 218 are bots on discord.js 14 or later;
the median has 3,859 lines. Their source was searched by pattern, and none of it was run. A pattern
counts a repository even where only a helper script matches, so read the shares as approximate. The
groups overlap.

## What bots do

| A bot… | Share | On Textile today |
| --- | --- | --- |
| listens for `ready` | 94% | Allowed, and never fires |
| reads `process.env` | 88% | Secrets come only from `secrets.get()` |
| registers its slash commands | 80% | They go in the Client's `commands` option |
| uses `setInterval` | 59% | Ends with the run |
| loads commands or events from folders | 58% | Fails: a run has no files |
| writes files | 44% | Fails, or is lost when the run ends |
| uses Mongo, Postgres, MySQL, or Redis | 41% | Fails: a run opens no TCP connection |
| has no `package-lock.json` | 40% | The CLI asks for one when the bot uses packages |
| uses collectors or `await*` | 39% | Throws |
| runs a web server | 33% | Needs a fetch handler instead |
| plays or records voice | 27% | Workflows can't use voice |
| uses a cron package | 17% | Needs `schedules` |
| uses SQLite | 11% | Needs rewriting for D1, whose calls are async |

## How far a port can go

| Group | Bots | Share |
| --- | --- | --- |
| Could port with no edits, once folders, environment variables, `ready`, and commands work | 19 | 9% |
| Need edits to their own code: storage, timers, collectors, or a web server | 113 | 52% |
| Use voice or a native package, such as an image library | 86 | 39% |

The first group is a ceiling: bots that keep state in variables or long `setTimeout`s aren't counted
out.

## The guide's bot runs unchanged

The discord.js guide's example bot is the template many of these follow. Its `index.js` lists
`commands/` and `events/` with `fs` and requires each file by a computed path. Sent by today's CLI,
it fails to load with `no such file or directory, readdir '/commands'`.

A prototype of about 40 lines changed only how the CLI joins files. It put each project file into the
bundle under its own path, and answered `fs` and computed `require()` from that table. The bot then
loaded in Textile's local runtime, declared its events and intents, and answered `/ping`, with none
of its files edited.

## Proposal

`textile port <APPLICATION_ID>`, run in the bot's own folder, in three steps:

1. **Make what's mechanical work without edits.** These belong to the platform and the CLI, so every
   bot gets them, ported or new:
   - The CLI packs the folders a bot loads from, as the prototype does.
   - Declared secrets are also in `process.env` when the code loads.
   - `clientReady` runs once each time a new revision is enabled.
   - Enabling registers the commands in the Client's `commands` option, so `port` only has to list the
     bot's own there.
   - The CLI reads pnpm, Yarn, and Bun lockfiles.
2. **Write the setup.** `port` finds the entry file, writes `textile.toml`, suggests grants from the
   discord.js methods the code calls, and offers to set each variable from `.env` as a secret. The
   bot's own token is never one of them, and a config file's token stays out of what's sent.
3. **List what's left.** For each remaining blocker, it prints the file and line and what replaces it,
   such as a collector's listener or an interval's `schedule()`. The same list goes to a file written
   for a coding agent, which can make the edits. Voice and native packages are named first, so nobody
   ports a music bot halfway.

`textile dev` then runs the result against a dev bot before the real one moves.

## Open question

Timers and collectors are the largest group of edits: 76% of bots use `setInterval`, a cron package,
or a collector, because they expect one process that stays alive. Keeping a bot's code in memory
between events would remove many of those edits, but it reverses the decision that every run
starts fresh. By itself it lifts the no-edits group only from 9% to 14%, since most of those bots also
need a database or a web server.
