---
title: Scripts and workflows
description: Run discord.js once with discord_script_run, or publish workflows that run on Gateway events, slash commands, cron schedules, and webhooks.
order: 2
---

Agents write plain discord.js. A script runs once, now. A workflow is published, then runs as the
bot on events, schedules, and HTTP requests while no agent is connected. Both run in sandboxed
[workerd](https://github.com/cloudflare/workerd) isolates that never see the bot's token; see
[Security](security.md). Before writing a bot, read [Building bots](building-bots.md): it covers
per-server settings, configuration commands, and serving many servers.

## Scripts

`discord_script_run` batches many Discord calls into one tool call. The source is a
module whose default export receives a discord.js `Client`:

```ts
import { type Client, EmbedBuilder } from 'discord.js'

export default async ({ client }: { client: Client<true> }) => {
  const channel = await client.channels.fetch('123456789012345678')
  if (!channel?.isSendable()) return 'no such channel'
  for (const title of ['One', 'Two', 'Three']) {
    await channel.send({ embeds: [new EmbedBuilder().setTitle(title)] })
  }
  return 'sent'
}
```

Pass `grants` with the call: `operations` lists catalog operation IDs, `families`
grants a family's read and write operations, and `hosts` lists hostnames the script
may `fetch()`. Destructive and admin operations must be named in `operations`. A
refused call fails inside the script with HTTP 403 and is listed in the result's `denied`.

Each script runs once in a fresh workerd process with no Gateway connection and no bot token.
Every request it makes, whatever its URL, reaches a broker in the relay. The broker matches
Discord calls to catalog operations, checks the grants, and replays them with the request's bot
token. Outbound HTTP reaches granted hosts on public addresses only. Discord's API answers on
`discord.com` alone: its other hosts are refused even when granted, except `cdn.discordapp.com`
for files and `status.discord.com`. One bot's scripts run one at
a time. A script is killed after `timeoutSeconds` (30 by default, 120 at most).

The HTTP relay offers the tool only when `DISCORD_OAUTH_ALLOWED_USER_IDS` is set.
Local stdio always offers it. workerd ships as an npm dependency for glibc Linux,
macOS, and Windows.

## Grants

Scripts and workflows take the same grants, and a workflow can also take `agents`: the names of
the [connected agents](agents.md) it may send messages to. An operation's family comes from its URL:
`role` holds a server's roles and a member's roles, and `channel` holds everything else under
`/channels/{channel_id}`, including permission overwrites, creating webhooks, and playing
soundboard sounds. `discord_api_search` shows each operation's family and risk class.

These grants let a bot manage roles, permission overwrites, and webhooks, and create its own
emojis:

```json
{
  "families": ["role", "channel", "emoji"],
  "operations": [
    "delete_guild_role",
    "delete_guild_member_role",
    "delete_channel_permission_overwrite",
    "create_application_emoji",
    "delete_application_emoji"
  ]
}
```

The `emoji` family lists application emojis. Creating, editing, or deleting one changes the
application, so each must be named, as must `create_application_command`, which registers
commands, `PRIMARY_ENTRY_POINT` commands included. A workflow registers
[its own commands](#slash-commands-and-context-menus) without it. Polls, entitlements, and a server's
soundboard sounds have families of their own: `poll`, `entitlement`, and `soundboard`.

The catalog holds every operation in Discord's published OpenAPI document. Scripts and
workflows can't call these, whatever they grant:

- Operations that reject a bot token because they act for a signed-in user:
  `get_my_guild_member`, `get_current_user_application_entitlements`, and
  `get_`, `update_`, and `delete_application_user_role_connection`.
- Credential routes under `/oauth2/applications/@me` and `/partner-sdk/`, which belong to
  OAuth apps and the Social SDK, not bots: `get_my_oauth2_application`, `partner_sdk_token`,
  `bot_partner_sdk_token`, `partner_sdk_unmerge_provisional_account`,
  `bot_partner_sdk_unmerge_provisional_account`, and
  `update_user_message_external_moderation_metadata`.
- Operations with a webhook or interaction token in their path, except answering the
  interaction the run received. A run holds no other token.

## Files

Scripts and workflows send files the way discord.js does, in `channel.send`, `message.reply`,
`interaction.reply`, `editReply`, `followUp`, and webhook messages:

```ts
import { AttachmentBuilder } from 'discord.js'

await interaction.reply({
  files: [
    new AttachmentBuilder(Buffer.from(csv), { name: 'export.csv' }),
    'https://images.example.com/chart.png',
  ],
})
```

- **From memory.** A `Buffer`, `Uint8Array`, `Blob`, or `File`, alone or in an
  `AttachmentBuilder`.
- **From a URL.** The run fetches an http or https URL like any other `fetch()`, so its host
  must be in `grants.hosts` and on a public address. An ungranted host fails the send with
  "Couldn't fetch the attachment", naming the host to grant. The file is named after the URL's
  last path segment, never its query.
- **Not from a path.** A run has no files, so a path such as `./chart.png` fails the send.

Textile caps one upload request, its files and message together, at 10 MiB, since the relay
holds it in memory. A larger upload, or a URL download past 10 MiB, fails before it reaches
Discord. Discord's own limits still apply: 10 MiB a file in servers without boosts, and 10
files a message.

## Workflows

A workflow is discord.js code that runs as the bot on Gateway events, cron schedules, and
inbound HTTP requests, while no agent is connected. It is written like an ordinary bot:

```ts
import { Client, Events, GatewayIntentBits } from 'discord.js'

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
})

client.on(Events.MessageCreate, async (message) => {
  if (message.content === 'ping') await message.reply('pong')
})

client.login(process.env.DISCORD_TOKEN)
```

`discord_workflow_publish` bundles the source with esbuild and loads it once in workerd to
find the events its clients listen for and the intents, schedules, and
[commands](#slash-commands-and-context-menus) they declare, then stores
the bundle as the workflow's next immutable revision. A workflow keeps its 30 most recent
revisions and the one it runs; publishing past that deletes the oldest, with its bundle. A
revision older than those 30 goes once it stops running, so it can't be enabled again.

A workflow may import npm packages listed in `dependencies`, with a version, range, or tag;
pass a `package-lock.json` as `lockfile` to pin every version. npm installs them from the
public registry with install scripts off, through a proxy that reaches only the registry.
Each revision records every package version it was built with. Publishing fails, before any
revision is stored, on a package that can't be bundled or loaded in workerd, such as a native
addon, and on a direct `schedule()` call given a handler that isn't a top-level export (see
[Later work](#later-work)). It only warns about names that look like discord.js's collectors,
which [throw when a run makes one](#interactions). Installs are capped at 256 MB
and two at a time per bot host. discord.js and `textile` always come from the platform, even
for a package that installs its own.

`discord_workflow_enable` runs a revision and returns its grants, intents, schedules, and commands;
Discord's privileged intents must be on in the Developer Portal first. While any workflow is
enabled, the bot stays online without agent calls. After a restart, workflows also run the
events Discord replays. A bot host that crashes can lose the few events it had received and not
run yet, so don't rely on an event for work that must never be missed.

Enabling another revision loses no events. Runs that started finish on the revision they started
on, and an event still waiting its turn runs on the new one, if that listens for it. Disabling or
deleting a workflow stops its runs and drops what waits.

To roll back, enable an earlier revision by its number. Where workflows run as user Workers on
Workers for Platforms, enabling a revision uploads its Worker first and switches to it only once
the upload succeeded: when it fails, the error says why, and the revision that ran before keeps
running. The replaced revision's Worker goes a few minutes later, once its runs in flight had
time to finish. Disabling or deleting a workflow deletes its Workers at once.

### Events and slash commands

Workflows listen for the discord.js events that Discord's Gateway dispatches produce. Each
workflow receives only the events its own intents cover, as Discord applies them:

| Intent | Events |
| --- | --- |
| `Guilds` | `guildCreate`, `guildUpdate`, `guildDelete`, `guildUnavailable`, `roleCreate`, `roleUpdate`, `roleDelete`, `channelCreate`, `channelUpdate`, `channelDelete`, `channelPinsUpdate`, `threadCreate`, `threadUpdate`, `threadDelete`, `threadListSync`, `threadMemberUpdate`, `threadMembersUpdate`, `stageInstanceCreate`, `stageInstanceUpdate`, `stageInstanceDelete` |
| `GuildMembers` | `guildMemberAdd`, `guildMemberUpdate`, `guildMemberRemove` |
| `GuildModeration` | `guildAuditLogEntryCreate`, `guildBanAdd`, `guildBanRemove` |
| `GuildExpressions` | `guildSoundboardSoundCreate`, `guildSoundboardSoundUpdate`, `guildSoundboardSoundDelete`, `guildSoundboardSoundsUpdate` |
| `GuildIntegrations` | `guildIntegrationsUpdate` |
| `GuildWebhooks` | `webhooksUpdate` |
| `GuildInvites` | `inviteCreate`, `inviteDelete` |
| `GuildVoiceStates` | `voiceStateUpdate`, `voiceChannelEffectSend` |
| `GuildPresences` | `presenceUpdate` |
| `GuildMessages`, or `DirectMessages` in DMs | `messageCreate`, `messageUpdate`, `messageDelete`, `messageDeleteBulk`; `channelPinsUpdate` in DMs |
| `GuildMessageReactions`, or `DirectMessageReactions` in DMs | `messageReactionAdd`, `messageReactionRemove`, `messageReactionRemoveAll`, `messageReactionRemoveEmoji` |
| `GuildMessageTyping`, or `DirectMessageTyping` in DMs | `typingStart` |
| `GuildMessagePolls`, or `DirectMessagePolls` in DMs | `messagePollVoteAdd`, `messagePollVoteRemove` |
| `GuildScheduledEvents` | `guildScheduledEventCreate`, `guildScheduledEventUpdate`, `guildScheduledEventDelete`, `guildScheduledEventUserAdd`, `guildScheduledEventUserRemove` |
| `AutoModerationConfiguration` | `autoModerationRuleCreate`, `autoModerationRuleUpdate`, `autoModerationRuleDelete` |
| `AutoModerationExecution` | `autoModerationActionExecution` |
| none | `interactionCreate`, `applicationCommandPermissionsUpdate`, `entitlementCreate`, `entitlementUpdate`, `entitlementDelete`, `subscriptionCreate`, `subscriptionUpdate`, `subscriptionDelete`, `userUpdate` |

`GuildMembers` and `GuildPresences` are privileged. In a guild, `MessageContent` also decides
whether a workflow sees message content and AutoMod's matched content. A new guild's voice
states need `GuildVoiceStates`; its presences, and members other than the bot and those in
voice, need `GuildPresences`. Without `GuildMembers`, `threadMembersUpdate` reports only the
bot joining or leaving a thread.

Each event runs each listening workflow for at most 30 seconds, with
[nothing left from other runs](#what-is-fresh-in-each-run), and listeners may receive partial
objects beyond [what a run has cached](#what-a-run-has-cached). A guild's
events run in order; [interactions](#interactions) have an order of their own. The bot's own
messages, typing, presence, audit log entries, and messages AutoMod blocked are not delivered,
since answering them could loop. Grants work as for scripts, and a workflow may also set the
bot's presence.

### Slash commands and context menus

List a workflow's commands in its Client's `commands` option, and enabling it registers them with
Discord:

```ts
import { Client, Events, SlashCommandBuilder } from 'discord.js'

const shop = new SlashCommandBuilder().setName('shop').setDescription('Open the shop')

const client = new Client({ intents: [], commands: [shop] })

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'shop') return
  await interaction.reply('Welcome to the shop.')
})
```

An entry is a `SlashCommandBuilder`, a `ContextMenuCommandBuilder`, plain JSON, or the
[`command` of a feature](building-bots.md#settings) from `defineSettings`. Registering them takes no
grant; answering them takes the `interaction` and `webhook` families.

- **What changes in Discord.** Commands are global. Enabling adds or replaces each by its name and
  type, and removes those the workflow no longer declares. Commands it never declared stay, such as
  ones a script registered. A command that didn't change costs no call, since Discord limits how
  many an application creates in a day. At Discord's limit on how many it has, replacing one with
  another name fails until you enable a revision without the old one.
- **When a workflow stops.** Disabling or deleting it removes its commands. Rolling back registers
  the older revision's, and removes the rest.
- **One workflow for each command.** Enabling a workflow fails while another enabled one declares the
  same command, and names that one.
- **When Discord refuses a command.** The new revision isn't enabled, the one before keeps running, and
  the error says which command and why, and which were registered by then. Enable it again to go on
  from there, or enable the one before to put its commands back. Enabling also stops after 80 seconds,
  and goes on the same way.
- **When a command can't be removed.** The workflow runs, or has stopped, as you asked, and a warning
  names what Discord may still show. There's nothing to repeat: Textile tries again the next time any
  of the bot's workflows is enabled, disabled, or deleted.
- **When something else removed a command.** Textile doesn't notice. Disable the workflow and enable it
  again.

Publishing fails on a command Discord would refuse, where that shows beforehand, such as a name with
spaces or the same command listed twice. An Activity's
[entry point command](#discord-activities) can't be listed.

### What is fresh in each run

Every event, schedule, and request evaluates your code again from the top, even while another run
is going. These start new each time:

- your source and the npm packages it imports, with every variable in them;
- the `Client`s you create, with their caches and listeners;
- the exports that `schedule()` knows, and the settings declared with `defineSettings`.

One isolate may serve many runs of a workflow, so these can be shared by runs before, after, or
beside yours:

- `globalThis` and the built-in objects, such as `Array.prototype`;
- the modules Textile and Node provide: `discord.js`, `textile`, and `node:*`.

Don't store anything on them: it may be gone in the next run, or change while yours waits. Keep
what must last in [KV](#state) or the bot's [database](#database).

Top-level code and packages use CPU time in every run, so import only what you need and move
expensive setup into the handler that needs it.

### What a run has cached

A run starts with empty caches, so each event brings what the bot host's own Gateway cache held
for it, as it stood before the event, and discord.js starts from that. A workflow gets only what
discord.js would have cached with its own intents:

- with `Guilds`: the event's guild, with its name, owner, and roles, so `guild.roles.cache`,
  `member.permissions`, and `channel.permissionsFor()` work in that guild; the event's channel or
  thread, and a thread's parent; and the bot's own member, so `guild.members.me`,
  `roles.highest`, `kickable`, and `manageable` work;
- with `GuildMembers`: the member who acted, or whom the event is about, with their roles. An
  event that carries its member, as a message does, brings it whatever the intents;
- with `GuildVoiceStates`: that member's voice state, and with `Guilds` its channel when the bot
  host has it, so `member.voice.channel` works, and a `voiceStateUpdate`'s old state is the
  channel they left or moved from (see [Reading events](#reading-events));
- for `messageUpdate` and `messageDelete`, the message as it was, so a deleted message's content
  is readable. Without `MessageContent`, its content follows the rule for new messages;
- whatever the intents, the type of the event's channel, so `message.channel.isThread()` is right.

The bot host keeps up to 4 MiB of cache per bot, voice states included, and the last 50 messages
of each channel. Past that, it forgets the least recently used messages first, then members,
then a guild's voice states, then whole guilds. It never keeps presences.

Anything else comes over REST: other guilds, other members, older messages. Handle a missing
slice: the bot host may have evicted the object, never seen it, or restarted since, and then the
object is a partial that knows only its IDs. Discord can't return a deleted message, so a
partial one has no content to fetch:

```ts
client.on(Events.MessageDelete, async (message) => {
  if (message.partial) return // deleted before the bot host saw it
  console.log(`${message.author.username} deleted: ${message.content}`)
})

client.on(Events.MessageCreate, async (message) => {
  if (!message.inGuild()) return
  // No roles means the event came without its guild: fetch them first.
  if (message.guild.roles.cache.size === 0) await message.guild.roles.fetch()
  const canManage = message.member?.permissions.has(PermissionFlagsBits.ManageMessages)
})
```

### Reading events

`voiceStateUpdate` passes the state before and the state after. With `GuildVoiceStates`, the
state before is the bot host's cached voice state, so its `channelId` is the channel the member
left or moved from, and null when they joined. The bot host may not know the state before: right
after it resumes a session it took over or restarted, it has seen only the updates since. Then the
state before is empty, and its `channelId` is null on a leave too, so a workflow that must not
miss a leave, such as one that times voice sessions, still keeps each join in KV.

`channel` on either state is the bot host's cached channel, or null when it has none: after a
resume, it may know a voice state's channel ID but not the guild's channels. Read `channelId`,
and fetch the channel with `client.channels.fetch(channelId)` when you need it:

```ts
client.on(Events.VoiceStateUpdate, async (before, after) => {
  if (before.channelId === after.channelId) return // muted, deafened, or streaming
  if (before.channelId !== null) console.log(`${after.id} left ${before.channelId}`)
  if (after.channelId === null) return // left voice
  const channel = await client.channels.fetch(after.channelId)
})
```

Other events read the same way. An update's state before is the bot host's cached object: a
channel, thread, role, or message as it was, or the guild for `guildUpdate`. Without one, it is
a stand-in that knows only its IDs and a channel's type, so keep what you must compare against
in KV. A delete hands over the cached object, or else what Discord sends: a deleted channel in
full, a deleted role by its ID.

Reactions, deletes, pins, invites, and webhook updates name their channel without its type. When
the bot host doesn't know the type either, as right after it resumes a session, a partial text
channel stands in. Fetch it before you rely on what kind of channel it is:

```ts
client.on(Events.MessageReactionAdd, async ({ message }) => {
  if (message.channel.partial) await message.channel.fetch()
  if (message.channel.isThread()) await message.channel.setArchived(true)
})
```

`guildCreate` fires when the bot joins a guild and for each of its guilds whenever its Gateway
session starts afresh: on startup, after a disconnect it can't resume, and when its workflows'
intents change. A resumed session replays the events it missed instead. With
`GuildVoiceStates`, the guild's `voiceStates` lists who is in voice at that moment, so a
workflow that keeps voice sessions in KV settles the ones whose leave it missed:

```ts
client.on(Events.GuildCreate, async (guild) => {
  for (const state of guild.voiceStates.cache.values()) {
    // state.id is in state.channelId right now
  }
})
```

Typing fires every few seconds while someone types, and each event runs a workflow, so listen
for it only when you need it.

Workflows can't listen for these discord.js events:

- `ready`, `clientReady`, `shardReady`, `shardResume`, `shardDisconnect`, `shardReconnecting`,
  `shardError`, and `invalidated`: the bot host owns the Gateway connection, and a workflow never
  connects. Listening for `ready` or `clientReady` is allowed and does nothing.
- `guildAvailable`: a run never has the guild cached, so every `GUILD_CREATE` is a
  `guildCreate`.
- `guildMemberAvailable`: discord.js emits it for a member it hasn't cached, which in a run is
  every member on every presence update. Listen for `presenceUpdate`.
- `emojiCreate`, `emojiUpdate`, `emojiDelete`, `stickerCreate`, `stickerUpdate`, and
  `stickerDelete`: Discord sends a guild's whole emoji or sticker list, and discord.js finds the
  change by comparing it with its cache, which a run doesn't have. Listen for
  `guildAuditLogEntryCreate`, whose entry names the emoji or sticker that changed.
- `guildMembersChunk` and `soundboardSounds`: they answer Gateway requests, and a workflow fetches
  members and sounds over REST.
- `voiceServerUpdate`: it carries the token for the bot host's own voice connection.
- `webhookUpdate`: a deprecated name for `webhooksUpdate`.
- `raw` and `cacheSweep`: a run gets each dispatch as its discord.js events, and its sweepers are
  off.

### Interactions

`interactionCreate` delivers slash commands, autocomplete, buttons, every kind of select menu,
and modal submits. A workflow answers the interaction it is handling with the `interaction` and
`webhook` families: `reply`, `deferReply`, `editReply`, `followUp`, `update`, `deferUpdate`,
`showModal`, and autocomplete's `respond`. Route components and modals by `customId` from one
listener.

discord.js's collectors, `awaitMessages`, `awaitReactions`, `awaitMessageComponent`, and
`awaitModalSubmit` wait for later events, which a run never sees. Making one throws, in a package
too, and the run's log says why. Handle the later event in its own listener instead.

```ts
import {
  ButtonStyle,
  Client,
  ContainerBuilder,
  Events,
  MessageFlags,
  ModalBuilder,
  TextInputStyle,
} from 'discord.js'

const client = new Client({ intents: [] })

const shop = () =>
  new ContainerBuilder()
    .addTextDisplayComponents((text) => text.setContent('# Shop'))
    .addSectionComponents((section) =>
      section
        .addTextDisplayComponents((text) => text.setContent('Sword: 10 coins'))
        .setButtonAccessory((button) =>
          button.setCustomId('buy:sword').setLabel('Buy').setStyle(ButtonStyle.Primary),
        ),
    )

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isChatInputCommand() && interaction.commandName === 'shop') {
    // Components v2: the container is the whole message, so it carries no content or embeds.
    await interaction.reply({ flags: MessageFlags.IsComponentsV2, components: [shop()] })
  } else if (interaction.isChatInputCommand() && interaction.commandName === 'redeem') {
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId('redeem')
        .setTitle('Redeem a code')
        .addLabelComponents((label) =>
          label
            .setLabel('Code')
            .setTextInputComponent((input) =>
              input.setCustomId('code').setStyle(TextInputStyle.Short),
            ),
        ),
    )
  } else if (interaction.isButton() && interaction.customId === 'buy:sword') {
    await interaction.deferUpdate()
    // ...charge the user, then
    await interaction.followUp({ content: 'Bought a sword.', flags: MessageFlags.Ephemeral })
  } else if (interaction.isModalSubmit() && interaction.customId === 'redeem') {
    await interaction.reply(`Redeemed ${interaction.fields.getTextInputValue('code')}.`)
  }
})
```

`update` and `deferUpdate` edit the message the component is on; `reply` and `deferReply`
send a new one. To change a Components v2 message, `update` it with new components, keeping
`MessageFlags.IsComponentsV2`.

Discord drops an interaction that gets no first response within three seconds, so
interactions never wait behind a guild's other events:

- Slash commands and autocomplete run at once.
- Clicks and modal submits run one after another, per workflow: each guild's in order with
  each other, and outside guilds, each user's. A double click on a "buy" button runs the
  second click once the first has finished, so it reads the balance the first one wrote.
- An interaction that can't start within two seconds of arriving, because a click before it
  is still running or every process is busy, is skipped, and Discord shows the user that it
  failed. Answer a click quickly, with `deferUpdate` or `deferReply` first when the work is
  slow.

Clicks don't run in order with the guild's messages or other events, or with other workflows,
so state those also write can interleave with them.

#### Commands users install

A command installed to a user works wherever that user is: in DMs with the bot, in group DMs
and DMs with other people, and in guilds the bot never joined. Turn on **User Install** under
**Installation** in the Developer Portal, then give the command `integration_types` and
`contexts`. This `/shop` is for both kinds of install, everywhere:

```ts
import {
  ApplicationIntegrationType,
  Client,
  InteractionContextType,
  SlashCommandBuilder,
} from 'discord.js'

const shop = new SlashCommandBuilder()
  .setName('shop')
  .setDescription('Open the shop')
  .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
  .setContexts(
    InteractionContextType.Guild,
    InteractionContextType.BotDM,
    InteractionContextType.PrivateChannel,
  )

const client = new Client({ intents: [], commands: [shop] })
```

The workflow answers these as any other interaction. Outside the bot's guilds, its answer is
the only thing it can send: calls that need the bot in the guild, like fetching a channel or a
member, fail there. `interaction.context` says where it ran, and
`interaction.authorizingIntegrationOwners` who installed the command.

### Schedules

To run on a schedule, a client lists five-field cron expressions, in UTC, in a `schedules`
option and listens for `schedule`:

```ts
import { Client } from 'discord.js'

const client = new Client({ intents: [], schedules: ['0 9 * * *'] })

client.on('schedule', async ({ cron, scheduledAt }) => {
  const channel = await client.channels.fetch('123456789012345678')
  if (!channel?.isSendable()) return
  await channel.send(`Digest for ${scheduledAt.toISOString().slice(0, 10)}`)
})
```

A workflow declares at most ten schedules, which together fire at most every five minutes, and
each client hears only its own schedules. Each tick runs at most once, however many bot hosts
there are, and schedules start when the workflow is enabled. Ticks fire on time
while the bot is offline too, where workflows run on Workers for Platforms, as on hosted Textile. A
relay that runs them itself holds them until the bot is back online. Ticks that nothing could fire
catch up afterwards: each schedule runs its most recent missed tick, late, and skips the earlier
ones, and `scheduledAt` says when it was due. A host that stops while a tick starts can lose that
tick, so schedules don't suit work that must never be skipped.

### Later work

Each run ends with its work, so a timer can't do something later: a run that ends with a
`setTimeout` or `setInterval` still waiting logs a warning. Schedule the work instead, with
`schedule(when, handler, payload)` from `textile`. When it falls due, a fresh run calls
`handler(payload, { id, scheduledAt })`.

A temporary ban that lifts itself:

```ts
import { Client, Events, GatewayIntentBits } from 'discord.js'
import { schedule, unschedule } from 'textile'

const client = new Client({ intents: [GatewayIntentBits.Guilds] })

export async function unban({ guildId, userId }: { guildId: string; userId: string }) {
  const guild = await client.guilds.fetch(guildId)
  await guild.members.unban(userId, 'Temporary ban ended')
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'tempban') return
  if (!interaction.inGuild()) return
  const user = interaction.options.getUser('user', true)
  const hours = interaction.options.getInteger('hours', true)
  // Scheduled first: if schedule() refuses, no ban is left without its end.
  const id = await schedule(`${hours}h`, unban, { guildId: interaction.guildId, userId: user.id })
  try {
    await interaction.guild?.members.ban(user, { reason: `Banned for ${hours} hours` })
  } catch (error) {
    await unschedule(id)
    throw error
  }
  await interaction.reply({ content: `Banned ${user} for ${hours} hours.`, ephemeral: true })
})
```

A reminder, which its author can cancel:

```ts
import { Client } from 'discord.js'
import { schedule, unschedule } from 'textile'

const client = new Client({ intents: [] })

export async function remind({ channelId, text }: { channelId: string; text: string }) {
  const channel = await client.channels.fetch(channelId)
  if (channel?.isSendable()) await channel.send(text)
}

// In a listener. Keep the ID to cancel the reminder later.
const id = await schedule(new Date('2026-12-24T18:00:00Z'), remind, {
  channelId: message.channelId,
  text: `${message.author}, your reminder`,
})

// In a later run, when its author cancels it.
await unschedule(id)
```

- `when` is a duration, in milliseconds or as text like `90s`, `10m`, `2h`, or `7d`; a `Date`;
  or a five-field cron expression, in UTC, which repeats until cancelled, at most every five
  minutes. Either way, it first fires within 366 days, and a time already past counts as now.
- `handler` must be a top-level export, since a later run calls it by its export name.
  `schedule()` checks the handler on every call: one that isn't an export throws, in the run
  that called it, and stores nothing. Publishing also fails, naming the handler, where it can
  prove the mistake: a direct call (`schedule` imported, or destructured from
  `require('textile')` into a `const`) given an inline function, or a function named nowhere
  but its declaration and that call.
- `payload` is plain data, as JSON keeps it, at most 8 KiB. Store anything larger with `kv`
  and schedule its key.
- `unschedule(id)` cancels a schedule, resolving whether it was still pending.

Schedules fire to the minute: each one fires once, in the minute after it falls due, however
many bot hosts there are. It runs the workflow's enabled revision, so a revision that no longer
exports the handler fails that run, and the run's error says how to cancel the schedule. A
disabled workflow's schedules wait until it is enabled again, and deleting the workflow cancels
them. Like ticks, they fire while the bot is offline where workflows run on Workers for Platforms.
One that nothing could fire in time fires late, once; a repeating one then moves on to its next
firing. As with ticks, a host that stops just as a
schedule fires can lose that firing. A bot has at most 1,000 schedules pending, and
`discord_workflow_list` counts them and shows the soonest 20, each with its payload's size but
not the payload, which can carry a secret.

### Webhooks

A workflow answers webhooks when it default-exports a fetch handler. It needs no Gateway
listeners, but calls Discord through a client created at the top level:

```ts
import { Client } from 'discord.js'
import { secrets } from 'textile'

const client = new Client({ intents: [] })

export default {
  async fetch(request: Request) {
    // The secret you gave the service that calls this route, set with discord_secret_set.
    const secret = await secrets.get('WEBHOOK_SECRET')
    if (request.headers.get('authorization') !== `Bearer ${secret}`) {
      return new Response('unauthorized', { status: 401 })
    }
    const { text } = (await request.json()) as { text: string }
    await client.rest.post('/channels/123456789012345678/messages', { body: { content: text } })
    return new Response('ok')
  },
}
```

Publish it with `secrets: ['WEBHOOK_SECRET']` (see [Secrets](#secrets)).

Once enabled, any request to `/workflows/<bot ID>/<name>` on the relay, or to a path below it,
runs the handler, [fresh](#what-is-fresh-in-each-run), for at most 10 seconds. Built-in endpoints
never live under `/workflows/`, so a route can't shadow one. Routes need no login, so a handler
verifies its sender, as above with a shared secret, or by a signature over the exact body bytes
it receives.
Request bodies are limited to 1 MiB, and a response body over about 700 KiB fails. The
response keeps only its status, body, and `Content-Type`, and is served with a sandbox
content security policy, since routes share the relay's origin. A disabled or deleted
workflow's route answers 404. Routes answer while the bot is offline too, where workflows run on
Workers for Platforms; a relay that runs them itself answers 503 with `Retry-After: 1`.
Each bot may have eight route requests waiting or running; more get 503
too. On Workers for Platforms, one caller may send 200 route requests in 10 seconds and then gets
429 with `Retry-After: 10`, and all callers together get 503 past 2,000. Both are counted
approximately, in each Cloudflare location. An IPv6 network (a /64) counts as one caller, and so do
all the Cloudflare Workers of one zone.

### State

A workflow keeps state between runs in its own key-value store:

```ts
import { kv } from 'textile'

const count = ((await kv.get<number>('count')) ?? 0) + 1
await kv.set('count', count)
```

Keep per-server settings, such as the role a feature gives, with `defineSettings`; see
[Building bots](building-bots.md#settings).

Values are anything JSON can hold. State belongs to the workflow, not a revision: it lasts
across runs, revisions, and restarts, and goes when the workflow is deleted. A workflow's
keys and values take at most 1 MiB together, and a key at most 512 bytes; a `set` past
either throws and stores nothing. Only one guild's events run in order with each other, and
its clicks and modal submits with each other. Slash commands, route requests, direct messages
from different channels, other guilds' events, and a guild's clicks beside its events run at
the same time, so their writes to one key can interleave, and the last one wins.

### Database

Each bot can have a D1 database, SQLite on Cloudflare, that every workflow of the bot which
declares it shares. Use KV for a workflow's own small state, like a counter or a setting, read
by its key. Use the database for real data: anything several workflows share, anything you
query by more than its key, like a leaderboard, and anything that has to change together, like
a balance and its ledger.

Publish the workflow with `database: true`, then use D1's own API in a listener or fetch
handler. The database is there only while a run handles something, not while the module loads:

```ts
import { db } from 'textile'

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'top') return
  const { results } = await db
    .prepare('SELECT member, coins FROM balances WHERE guild = ? ORDER BY coins DESC LIMIT 10')
    .bind(interaction.guildId)
    .all()
  await interaction.reply(results.map(({ member, coins }) => `<@${member}>: ${coins}`).join('\n'))
})
```

`db.prepare(sql)` returns a statement, with `bind(...)` for its `?` placeholders and `first()`,
`all()`, `run()`, and `raw()` to run it. `db.exec(sql)` runs plain SQL, and `db.batch([...])`
runs statements as one transaction: they commit together or not at all, and no other write lands
between them.

So a purchase checks the balance and debits it in one batch. Its ledger row takes the cost from a
subquery that finds the member only when they can pay; otherwise the subquery is NULL, the
`NOT NULL` cost fails the insert, and the whole batch fails with it, debit included:

```ts
// CREATE TABLE balances (guild TEXT NOT NULL, member TEXT NOT NULL,
//   coins INTEGER NOT NULL CHECK (coins >= 0), PRIMARY KEY (guild, member))
// CREATE TABLE ledger (guild TEXT NOT NULL, member TEXT NOT NULL, item TEXT NOT NULL,
//   cost INTEGER NOT NULL)
await db.batch([
  db
    .prepare(
      `INSERT INTO ledger (guild, member, item, cost)
       VALUES (?1, ?2, ?3,
         (SELECT ?4 FROM balances WHERE guild = ?1 AND member = ?2 AND coins >= ?4))`,
    )
    .bind(guild, member, item, cost),
  db
    .prepare('UPDATE balances SET coins = coins - ?3 WHERE guild = ?1 AND member = ?2')
    .bind(guild, member, cost),
])
```

A purchase the balance can't cover, or by a member with no balance, throws and records nothing.
When two purchases race for one balance that covers only one, the second fails whole. A balance
read in one call and written in another can't do that: another run can write between them.

Create and change tables with `discord_database_query`, before enabling the workflows that need
them. A read, one `SELECT`, `EXPLAIN`, or `VALUES` statement, runs at once and shows each
statement's rows, up to 100, with the rows it read and wrote, how long it took, and the
database's size. Anything else is a write, every `PRAGMA` included, since some change the
database. A write runs nothing at first: it returns a preview token for exactly that SQL and
those parameters, which runs it once, within 60 seconds. Without parameters, one write may hold
several statements, as a migration does. Parameters are strings, as D1's query API takes them: a
numeric column stores `"100"` as the number 100, and NULL goes in the SQL itself. An expression
like `SUM(coins) > ?` compares the parameter as text, so write `CAST(? AS INTEGER)` there.

Textile creates the database the first time a workflow that declares it is enabled, or the first
time `discord_database_query` writes to it. It belongs to the bot, not a workflow: deleting every
workflow keeps it. A workflow that didn't declare it gets an error from `db` saying so. The
database needs workflows to run as user Workers on Workers for Platforms; on a relay that runs
them in its own workerd, `db` throws and `discord_database_query` refuses.

D1's [limits](https://developers.cloudflare.com/d1/platform/limits/) apply to each bot's database:
10 GB of data, 30 seconds per query, 100 KB of SQL and 100 bound parameters per statement, 2 MB
per row, and 1,000 queries per run. A run's own deadline, 30 seconds for an event or tick and
10 for a route request, covers its queries too. Rows read and written are billed to the relay's
Cloudflare account, so `discord_database_query` shows them for each statement.

### Secrets

A credential, such as a webhook's shared secret or an outside service's API key, never goes in
a workflow's source, which every revision stores and returns. Set it as one of the bot's secrets
with `discord_secret_set`, then read it in a listener or fetch handler:

```ts
import { secrets } from 'textile'

const apiKey = await secrets.get('WEATHER_API_KEY')
```

A workflow reads only the secrets it declares when published, in `discord_workflow_publish`'s
`secrets` list, and `get` throws for any other. Enabling fails while a declared secret is unset.
Names take 1 to 64 uppercase letters, digits, and underscores, not starting with a digit; values
take up to 8 KiB. Each run reads the current value, so setting a secret again takes effect on
the next run.

Secrets belong to the bot, so all its workflows share them. Bot hosts encrypt them with the key
they encrypt bot tokens with, so storage holds only ciphertext. No tool returns a value:
`discord_secret_list` shows each secret's name and when it was set, and `discord_secret_delete`
removes one. A value a run reads is redacted from its logs and errors.

### Connected agents

`agents.connect(client, 'helper')`, with `agents` from `textile`, passes direct messages to the bot
and messages that mention it to an agent running on someone's own computer, which answers in
Discord by itself. [Talk to your agent](agents.md) sets it up. `agents.deliver(name, event)` hands
an event of your own to [a program you wrote](agents.md#reach-a-program-of-your-own).

### Discord Activities

A workflow can carry a [Discord Activity](https://docs.discord.com/developers/activities/overview):
a web app that opens inside Discord. Textile serves its files, signs its users in, and runs its
API in the workflow's fetch handler, which knows who signed in and uses the bot's database like
any run. The Activity needs no server of its own. Activities need workflows to run on Workers for
Platforms; elsewhere, publishing one fails and says so.

1. **Publish the Activity.** Pass its files in `discord_workflow_publish`'s `activity`, by path:
   text as it is, other files as `{ "base64": "..." }`. It needs `index.html`, at most 200 files,
   and 2 MiB in all. Serve larger assets from a host of your own, under a URL mapping of theirs.
   Paths under `api/` belong to the fetch handler. The result's `activity` is the Activity's
   address on the relay's Activity host, `<Activity host>/<bot ID>/<name>`.
2. **Set it up in the Developer Portal.** Under **Activities**, turn on **Enable Activities**.
   Under **URL Mappings**, map the root, `/`, to the `activity` address from step 1. Under
   **OAuth2**, add a redirect; `https://127.0.0.1` will do, since the SDK brings the user back.
   Copy the **Client Secret** from **OAuth2**.
3. **Give Textile the client secret.** Set it as the bot's secret `DISCORD_CLIENT_SECRET` with
   `discord_secret_set`. Textile trades sign-in codes with it. The name is reserved: no workflow
   can declare it, so no run ever reads it.
4. **Enable the workflow** with `discord_workflow_enable`.

The client signs in with Discord's
[Embedded App SDK](https://github.com/discord/embedded-app-sdk), then calls its API under
`/.proxy/api/` with the access token. Discord's CSP lets an Activity load only what its URL
mappings reach, so this one, with no build step, imports the SDK through a second mapping, `/npm`
to `cdn.jsdelivr.net/npm`, listed above `/`:

```html
<!doctype html>
<p id="score">Signing in…</p>
<button id="play">Play</button>
<script type="module">
  import { DiscordSDK } from '/.proxy/npm/@discord/embedded-app-sdk@2.5.0/+esm'

  // The Activity's address is <application ID>.discordsays.com.
  const clientId = location.hostname.split('.')[0]
  const sdk = new DiscordSDK(clientId)
  await sdk.ready()
  const { code } = await sdk.commands.authorize({
    client_id: clientId,
    response_type: 'code',
    state: '',
    prompt: 'none',
    scope: ['identify'],
  })
  // Textile answers this one: it trades the code with the client secret.
  const { access_token } = await (
    await fetch('/.proxy/api/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
  ).json()
  await sdk.commands.authenticate({ access_token })

  const api = (path, init = {}) =>
    fetch(`/.proxy/api/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${access_token}`, ...init.headers },
    }).then((response) => response.json())
  const show = ({ score }) => (document.querySelector('#score').textContent = `Score: ${score}`)
  show(await api('score'))
  document.querySelector('#play').onclick = async () =>
    show(await api('score', { method: 'POST' }))
</script>
```

The `identify` scope is required: Textile reads the user from it. Every request under `api/`
other than `api/token` must carry the access token. Textile asks Discord whom it belongs to, and
that it was issued to this bot's application, before anything runs; a request without a valid one
gets 401 and runs nothing. A token Discord accepted is trusted for up to a minute, and one it
refused stays refused for 30 seconds. Each bot's sign-ins and token checks share a budget of
calls to Discord; past it, or while Discord says to wait, a request gets 503 with `Retry-After`,
so the client tries again then rather than signing its user out. So does a caller whose tokens or
codes Discord refused ten times within a minute.

The Activity host takes 4,000 requests in 10 seconds in each Cloudflare location, for every
Activity together: 2,000 through Discord, and 200 from anyone who opens an Activity directly. Past
their own limit, callers get 429, and past the total, 503, both with `Retry-After: 10`.

The fetch handler then gets the signed-in user's Discord ID in the `x-textile-discord-user-id`
header. Textile removes that header from everything callers send, on Activity and webhook
requests alike, so the handler can trust it whenever it is there. The access token itself never
reaches the handler: its Discord calls go out as the bot, so the token would be no use to it.
Anything that needs the user's own Discord data, such as their servers, the client asks Discord
for itself. This handler, published with `database: true` beside the file above, keeps each
player's score:

```ts
import { db } from 'textile'

export default {
  async fetch(request: Request) {
    const player = request.headers.get('x-textile-discord-user-id')
    // Absent on the workflow's public route, /workflows/<bot ID>/<name>.
    if (player === null) return new Response('Sign in through the Activity.', { status: 401 })
    if (request.method === 'POST') {
      await db
        .prepare(
          `INSERT INTO scores (player, score) VALUES (?, 1)
           ON CONFLICT (player) DO UPDATE SET score = score + 1`,
        )
        .bind(player)
        .run()
    }
    const row = await db.prepare('SELECT score FROM scores WHERE player = ?').bind(player).first()
    return Response.json({ score: row?.score ?? 0 })
  },
}
```

Create its table first with `discord_database_query`:
`CREATE TABLE scores (player TEXT PRIMARY KEY, score INTEGER NOT NULL)`. Activity requests run as
route requests do: 10 seconds each, within the bot's eight at once, recorded as `HTTP` runs in
`discord_workflow_logs`.

To open the Activity from Discord, users pick it from the Activity launcher, or run its entry
point command. Enabling Activities creates one, **Launch**, which Discord answers itself. For the
workflow to answer it instead, for example to check something first, register the
`PRIMARY_ENTRY_POINT` command with handler `1` (`APP_HANDLER`) from a script. An application has
one, global only, so this script edits Discord's **Launch** if it exists, granted
`list_application_commands`, `create_application_command`, and `update_application_command`:

```ts
import { ApplicationCommandType, type Client, EntryPointCommandHandlerType } from 'discord.js'

export default async ({ client }: { client: Client<true> }) => {
  const commands = await client.application.commands.fetch()
  const launch = commands.find(({ type }) => type === ApplicationCommandType.PrimaryEntryPoint)
  const command = {
    name: 'launch',
    description: 'Open the scoreboard',
    type: ApplicationCommandType.PrimaryEntryPoint,
    handler: EntryPointCommandHandlerType.AppHandler,
  }
  return launch === undefined
    ? client.application.commands.create(command)
    : client.application.commands.edit(launch, command)
}
```

The workflow then answers it, granted the `interaction` family:

```ts
client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isPrimaryEntryPointCommand()) await interaction.launchActivity()
})
```

Any other command or component can answer with `launchActivity()` too, as its first response.

### Logs and changes

`discord_workflow_logs` shows the bot's recent runs, newest first: each run's event
(`schedule <cron>` for a tick, `schedule <handler>` for work it scheduled, `HTTP` and the method
for a route request), outcome, error, and
console output, filtered by workflow or to failures only. A run keeps up to 16,384 characters of
output; one that timed out or crashed keeps none. Bot and interaction tokens, and the secrets a
run read, read `[redacted]` in logs and errors. Runs stay readable for 7 days, up to the newest 1,000 per workflow. Bot hosts
delete expired runs at startup, and at most hourly while workflows run.

Anyone with relay access and the bot's token manages its workflows. Every publish, enable,
disable, and delete is recorded with the acting human's Discord user ID, and
`discord_workflow_list` shows the latest changes. Workflow tools need
[bot hosting](https://github.com/mia-cx/textile#bot-hosting).
