---
title: Building bots
description: How agents design workflows that serve many servers and are configured inside Discord, with per-server settings and one configuration command per feature.
order: 3
---

Read this before you write a workflow. [Scripts and workflows](workflows.md) covers the mechanics;
this page covers how a bot should be built.

## Rules

1. **Never write server-specific values into source.** Roles, channels, users, thresholds, and
   messages are settings. You change behaviour through code; people change settings from inside
   Discord, with no agent call and no republish. Publishing warns about Discord IDs it finds in
   the source.
2. **Serve many servers.** Key all state by guild ID. A feature stays off in a server until
   someone there configures it.
3. **Give each feature its own configuration command,** such as `/autorole` or `/levels`, with
   `view`, `set`, and `reset`. Only members with Manage Server see it, and its handler checks
   again, since server admins can change who sees a command.

`defineSettings` from `textile` does all three.

## Settings

Declare a feature's settings once:

```ts
import { Client, Events, GatewayIntentBits } from 'discord.js'
import { defineSettings } from 'textile'

const autorole = defineSettings({
  name: 'autorole',
  description: 'Give new members a role',
  settings: {
    role: { type: 'role', description: 'The role new members get' },
    bots: { type: 'boolean', default: false, description: 'Give bots the role too' },
  },
})

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] })

// `set` takes only a role the member could give out themselves.
client.on(Events.InteractionCreate, (interaction) => autorole.handle(interaction))

client.on(Events.GuildMemberAdd, async (member) => {
  const settings = await autorole.get(member.guild.id)
  if (settings?.role === undefined) return // off in this server
  if (member.user.bot && !settings.bots) return
  await member.roles.add(settings.role)
})
```

Publish it granted the `interaction`, `webhook`, `guild`, and `role` families: the first two
answer the command, `guild` checks who may choose a role, and `role` gives it.

- **Types:** `role`, `channel`, `user`, `boolean`, `integer`, and `string`. Add `list: true` for
  a list, as in `{ type: 'channel', list: true, description: 'Channels to stay quiet in' }`.
- **Lists:** a list of roles, channels, or users, up to 25 of them, is picked from Discord's own
  select: `set` answers with one for each such list, holding what's saved, and each choice saves
  at once. A feature has at most 13 of these lists. Any other list is typed into one text
  option: numbers or true/false separated by spaces or commas, and strings separated by commas.
  Say so in its description.
- **Lengths:** a string takes up to 100 characters and a typed list up to 1,000. Set
  `maxLength`, up to 6,000, for more, such as a welcome message.
- **Names:** lowercase letters, digits, dashes, and underscores, up to 32 characters. Descriptions
  take up to 100 characters. A feature has at most 25 settings.
- **`get(guildId)`** returns the server's settings with defaults filled in, or `undefined` until
  someone in that server runs `set`. Role, channel, and user settings hold IDs. An unset list is
  `[]`.
- **`handle(interaction)`** answers the feature's command and its selects, and returns `true`;
  for any other interaction it returns `false`. Every answer is ephemeral and pings no one, and
  one too long for a message comes as a file. Members without Manage Server are refused.
- **Roles:** the bot gives a role with its own permissions, so `set` and its selects take a role
  only from a member who could give it out themselves: the owner, or a member whose roles grant
  Manage Roles server-wide, choosing a role below their highest. A channel's overwrites don't
  count. No one can choose @everyone or a role an integration manages. Checking this fetches the
  guild, so grant the `guild` family. The bot, in turn, can give only roles below its own highest
  role, so tell people to drag its role above the ones they choose.
- **`command`** is the command to register. It shows only to members with Manage Server, only in
  servers.
- **Storage:** each server's settings are one KV key, `settings:<name>:<guild ID>`.
- **Where to call it:** at the top level. Publishing loads the workflow once and keeps what it
  declares then with the revision.

### On the site

A feature also shows on the site, under Servers, as a form over all its settings, with nothing more
to write. It appears as soon as the revision that declares it is enabled. Someone with Manage Server in a
server the bot is in can change it there under the same rules as the command, and both read and
write the same settings. The site shows your names and descriptions, so write them for the people
who run servers. It lists only the channels that person can see. Users are typed as IDs.

### Register the command

Register each feature's command once, and again whenever its settings change. Run a script with
`discord_script_run`, granted `create_application_command`, that declares the same settings:

```ts
import type { Client } from 'discord.js'
import { defineSettings } from 'textile'

export default async ({ client }: { client: Client<true> }) => {
  const autorole = defineSettings({
    name: 'autorole',
    description: 'Give new members a role',
    settings: {
      role: { type: 'role', description: 'The role new members get' },
      bots: { type: 'boolean', default: false, description: 'Give bots the role too' },
    },
  })
  await client.application.commands.create(autorole.command)
}
```

`commands.create` adds or replaces one command by name and leaves the bot's other commands alone.
Never register with `commands.set`, which replaces all of them.

## Where state goes

- **Settings:** `defineSettings`.
- **Small state:** `kv`, keyed by guild, such as `starboard:<guild ID>`. A workflow's keys and
  values take at most 1 MiB together, shared by every server.
- **Credentials:** `secrets`. They belong to the bot, never to a server. Never put them in source
  or KV.
- **Records that grow with servers and members,** such as XP per member, and anything several
  workflows share or must change together, such as a balance and its ledger: the bot's
  [database](workflows.md#database), with `database: true` and `db` from `textile`. Key every
  table by guild ID. Write what must change together in one `db.batch`, which is one transaction.
  Create its tables with `discord_database_query` before enabling the workflow.

## Interactions

- Answer within three seconds. Call `deferReply` or `deferUpdate` first when the work is slow.
- Slash commands run at once, side by side. Two `set`s at the same moment can interleave, and the
  last write wins.
- Clicks and modal submits run one at a time per guild, so a double click reads what the first
  click wrote.
- No variable lasts from one run to the next. Put everything a later click needs in its `customId` or in KV.
- Make every handler idempotent. An event can run twice when a bot host restarts or a big bot
  gets more shards, so key one-time effects, like XP for a message, by the event's own ID.

## Files

Send files the way discord.js does: a `Buffer` or `AttachmentBuilder`, or a URL whose host is in
`grants.hosts`. A run has no filesystem, so a path fails. One upload takes at most 10 MiB.

## Limits

| What | Limit |
| --- | --- |
| An event or schedule tick | 30 seconds |
| A route request | 10 seconds, 1 MiB body |
| KV | 1 MiB per workflow, 512-byte keys |
| Database | 10 GB per bot, 30 seconds per query, 1,000 queries per run |
| Schedules | 10 per workflow, at least 5 minutes apart |
| Secrets | 8 KiB per value |
| Uploads | 10 MiB per request |
| Run logs | 7 days, the newest 1,000 per workflow |
