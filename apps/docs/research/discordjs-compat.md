---
title: discord.js compatibility
description: Which discord.js and @discordjs/* APIs run unchanged under discordjs_compat, which Textile replaces, and which it refuses.
---

`discordjs_compat` maps `discord.js` and `@discordjs/*` imports in workflows and scripts to
Textile's build, as workerd's `nodejs_compat` maps `node:` modules. This matrix sets that
build's scope. It covers discord.js 14.27.0 and the `@discordjs/*` versions it pins in
`pnpm-lock.yaml`: rest 2.6.3, ws 1.2.3, builders 1.14.1, collection 1.5.3, formatters 0.6.2,
util 1.2.0, and voice 0.19.2.

## Target runtime

- Each Gateway event, cron tick, or HTTP request runs in a fresh, short-lived isolate: self-hosted
  workerd today, Workers for Platforms user Workers later.
- The isolate has no Gateway socket. A gateway host holds the bot's connection and forwards each
  subscribed event over HTTP, and the isolate's `Client` gets that one event injected.
- Every request leaves through an outbound Worker. Discord REST calls go to a per-bot broker, a
  Durable Object that checks grants, rate-limits, and adds the bot token, so code never holds it.
  Multipart uploads pass through the broker. Reads from Discord's CDN are always allowed; other
  hosts need a host grant.
- Nothing in memory survives between runs: no persistent cache, no long-lived timers, and no
  waiting for later events. Per-workflow KV, `schedule()`, and inbound HTTP routes are the
  durable primitives.
- Isolates can't use voice (UDP).

## Verdicts

- **works**: upstream code runs unchanged.
- **replaced**: Textile's build swaps in a Workers-native implementation with the same API.
- **refused**: the API can't work, so it fails at type check and at runtime, and points the
  author to the alternative.

A refused member is typed as `Refused<'reason'>`, a branded type with no call or construct
signature, so `tsc` prints the reason: `This expression is not callable. Type 'Refused<"…">' has
no call signatures.` At runtime it throws a `TextileUnsupportedError` with the same reason.
Publishing loads each bundle once, so a refused module-level call fails the publish. Globals,
like `setTimeout`, can't carry a type error; their refusals are runtime-only.

Citations to `src/…` are in `discord.js@14.27.0`. Others name their package, or a path in this
repository.

## Client lifecycle and events

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `new Client(options)` | replaced | Upstream builds a `WebSocketManager` and `ClientVoiceManager` for a socket it would own (`src/client/Client.js:87-100`). | A `Client` subclass registers for event injection, forces partials, zeroes sweeper and REST timers, and starts `Ready` (`packages/isolate/runtime/shim.js:31-61`). |
| `client.login(token)` | replaced | Upstream calls `ws.connect()` to open the Gateway (`src/client/Client.js:216-235`). | Resolves at once without connecting. The token, usually `process.env.DISCORD_TOKEN` and undefined here, is ignored; the broker adds the real one. |
| `client.destroy()` | replaced | Upstream sets the REST token to `null` (`src/client/Client.js:250-257`), so later calls in the run fail. | No-op. |
| `client.user`, `client.application`, `client.isReady()` | replaced | READY sets them, and READY never reaches an isolate (`src/client/Client.js:242`). | Set from the bot identity sent with each run (`packages/isolate/runtime/entry.js:151-154`). `isReady()` is `true`. |
| `client.ws.ping`, `client.readyAt`, `client.readyTimestamp`, `client.uptime` | replaced | `ping` averages shards the isolate lacks, giving `NaN` (`src/client/websocket/WebSocketManager.js:117`); `readyTimestamp` is set only by `triggerClientReady` (`:375`). | The event envelope carries the shard's last heartbeat latency and session start. |
| Dispatch events (`messageCreate`, `interactionCreate`, `guildMemberAdd`, `threadCreate`, `voiceStateUpdate`, …) | works | The injected packet runs upstream's own handler (`src/client/websocket/WebSocketManager.js:336-359`), and the handlers in `src/client/websocket/handlers` and `src/client/actions` list every event a dispatch can fire. | Every dispatch-backed event can be subscribed, each gated by its intent in guilds and DMs (`DISPATCHES` in `packages/isolate/src/workflows.ts`; the table in `apps/docs/content/workflows.md`). Partials are all on, and the entry seeds what each handler must find cached from the event's cache slice (`seed` in `packages/isolate/runtime/entry.js`): the event's guild with roles, its channel and a thread's parent, the member who acted, and the message an update or delete changes, as they were. What the slice lacks stands in by ID: the guild, the channel (an interaction outside guilds brings its own, group DMs included), a thread for thread events, the object an update changes, and what a delete removes (`SUBJECTS`). `apps/docs/content/workflows.md` lists the dispatch events left out, and why. |
| `guildCreate` | replaced | Upstream emits `guildCreate` only for a guild it hasn't cached; guilds a new session's READY lists come back as `guildAvailable` (`src/client/websocket/handlers/GUILD_CREATE.js`). | A run never has the guild cached, so every `GUILD_CREATE` is a `guildCreate`: on joins, and for each guild whenever a session starts afresh. A workflow reconciles state it keeps, such as voice sessions, from the guild's `voice_states`. |
| `raw` | replaced | Upstream emits `raw` before `handlePacket` (`src/client/websocket/WebSocketManager.js:233`), which the injection path skips. | The entry emits `raw` with the packet before injecting it. |
| `clientReady` (`ready`), `shardReady`, `shardResume`, `shardDisconnect`, `shardReconnecting`, `shardError`, `invalidated` | refused | Lifecycle of a socket the gateway host owns (`src/client/websocket/WebSocketManager.js:241-300`). | Type: these keys in the client's event map are `@deprecated`, so editors strike them through without failing the build. Publish succeeds with a warning to the publisher, human or agent: "Workflows never connect, so `clientReady` never fires. Register commands from a script or at deploy, and run startup work on a schedule." |
| `debug`, `warn`, `error` | works | Plain `EventEmitter` events on the client. | Fire for what happens inside the run. An unheard `error` throws, as in Node. |
| `presence` client option | replaced | Upstream sends it in IDENTIFY (`src/client/Client.js:221-223`). | Publishing reads it, and the gateway host applies it. |
| `shards`, `shardCount`, `closeTimeout`, `waitGuildTimeout`, `ws` client options | refused | They configure the Gateway connection (`src/util/Options.js`), which the gateway host owns. | Type: `Refused`. Runtime: the constructor throws "Textile's gateway host runs the bot's Gateway connection; remove `shards`." |

## Caches and managers

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| Manager caches (`client.guilds.cache`, `guild.roles.cache`, `channel.messages.cache`, …) | replaced | `CachedManager` holds only what this isolate saw (`src/managers/CachedManager.js:42`), and the isolate ends with the event. | Each run starts with the event's own guild and roles, channel, acting member, and old message seeded from the gateway host's cache, when the host has them (`packages/bot-host/src/cache.ts`); the run's fetches fill the rest. A count or listing over a whole cache reflects one run; use the manager's `fetch()`. |
| `client.emojis` | refused | Aggregates every cached guild's emojis (`src/client/Client.js:182`), which one run never has. | Type and runtime: "Use `guild.emojis.fetch()` or `client.application.emojis.fetch()`." |
| REST-backed manager methods (`fetch`, `create`, `edit`, `delete`, list fetches) | works | Each is a REST call through `client.rest`, e.g. `src/managers/ChannelManager.js:124`. | The broker checks each call's grant. |
| `client.channels.fetch(id)` | replaced | Upstream drops a guild channel whose guild isn't cached unless `allowUnknownGuild` is set (`src/managers/ChannelManager.js:124-131`). | `allowUnknownGuild` defaults to `true` (`packages/isolate/runtime/shim.js:54`). |
| Event channels (`message.channel`, `reaction.message.channel`) | replaced | discord.js resolves the channel from cache. Without the slice, the stand-in defaults to `TextChannel`, even for a message in a thread (#96); thread events get a thread stand-in. | The gateway host sends the cached channel, and a thread's parent, with the event, so it is the right class with its name and overwrites. An uncached channel still stands in. |
| `guild.members.fetch()` with no options, `query`, or a user array | replaced | Sends Gateway opcode 8 through `guild.shard` and waits on chunks (`src/managers/GuildMemberManager.js:212-300`). | No options becomes paginated `GET /guilds/{id}/members` (`list`, `:346`); `query` becomes `search` (`:326`); a user array becomes one `GET` per user. |
| `guild.members.fetch({ withPresences: true })` | refused | Presences arrive only over the Gateway (`src/managers/GuildMemberManager.js:277`). | Type: `withPresences` is `Refused`. Runtime: "Presences come only over the Gateway; subscribe to `presenceUpdate`." |
| `guild.members.me` | replaced | With partials on, returns a role-less partial member (`src/managers/GuildMemberManager.js:150-157`). | Seeded with the bot's cached member in the event's guild, for a workflow with `Guilds`, so `roles.highest`, `kickable`, and `manageable` compare against it (`packages/isolate/test/cache-slice.test.ts`). Without the slice, it is still the partial. |
| `client.guilds.fetchSoundboardSounds()` | replaced | Sends opcode 31 over a shard and waits on a timer (`src/managers/GuildManager.js:305-350`). | One `GET /guilds/{id}/soundboard-sounds` per guild. |
| `client.guilds.create()` | replaced | After the REST call, waits up to 10 s for a `GUILD_CREATE` that never reaches the isolate (`src/managers/GuildManager.js:225-245`). | Resolves with the REST response at once. |
| `makeCache`, `Options.cacheWithLimits`, `LimitedCollection` | works | In-memory structures (`src/util/LimitedCollection.js`). | Limits apply within one run. |

## Structures and their methods

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| REST-backed methods (`message.reply/edit/delete/react/pin/startThread`, `member.roles.add/kick/ban/timeout`, `channel.send/bulkDelete/createWebhook`, `thread.setArchived/join`, `guild.edit/fetchAuditLogs`) | works | Each wraps a REST call, e.g. `src/structures/interfaces/TextBasedChannel.js:177,313`. | The broker checks each call's grant. |
| `channel.sendTyping()` | works | `POST /channels/{id}/typing` (`src/structures/interfaces/TextBasedChannel.js:207`). | |
| `.fetch()` on partials (`message`, `reaction`, `user`, `member`) | works | REST; partials are always on (`packages/isolate/runtime/shim.js:28-44`). | |
| Interaction responses (`reply`, `deferReply`, `editReply`, `followUp`, `deleteReply`, `fetchReply`, `update`, `deferUpdate`, `showModal`, `respond`) | works | REST on the interaction webhook with the interaction token (`src/structures/interfaces/InteractionResponses.js`). | The broker sends these without the bot token (`packages/isolate/src/broker.ts:224`). Interactions never wait behind a guild's events, nor for their workflows to compile (#108), so the 3 s answer window covers delivery and cold start. Commands and autocomplete run at once; clicks and modal submits run in order per guild, or per user outside guilds, and are skipped when they can't start within 2 s of arriving (`queueOf` in `packages/isolate/src/workflows.ts`). Covered in guilds, the bot's DM, group DMs, and guilds the bot isn't in, Components v2 included (`packages/isolate/test/workflow-shim.test.ts`). |
| Payload-backed reads (`interaction.options`, `memberPermissions`, `appPermissions`, `message.member`, `message.mentions`) | works | Parsed from the event payload. | |
| Cache-derived permission getters (`member.permissions`, `manageable`, `kickable`, `bannable`, `moderatable`, `channel.permissionsFor`, `viewable`, `roles.highest`, `roles.everyone`) | replaced | Computed synchronously from role and overwrite caches (`src/structures/GuildMember.js:333-383`, `src/structures/GuildChannel.js:177`). Empty caches yield no permissions or throw `GuildUncachedMe`. | The seeded guild's roles, the event's channel, and the acting member make them right in the event's guild (`packages/isolate/test/cache-slice.test.ts`). In other guilds, or when the slice is missing, fetch the guild's roles first. |
| `message.guild`, `channel.guild` | replaced | Resolved from the guild cache (`src/structures/Message.js:585`). Without the slice, the stand-in is an unavailable guild with only an ID. | The seeded guild, with its name, owner, and roles. |
| Old state in update and delete events (`messageUpdate`, `messageDelete`, `channelUpdate`, `roleUpdate`, `guildUpdate`) | replaced | discord.js hands over its cached object as it was, or a partial (`src/client/actions/MessageDelete.js`, `MessageUpdate.js`). | The slice brings the cached object, so a deleted message's content is readable. Without `MessageContent`, its content follows the rule for new messages. Past the cache's bound, or before the host saw it, it is a partial; Discord can't return a deleted message. |
| `guild.shard` | refused | `client.ws.shards.get(shardId)` (`src/structures/Guild.js:142`) has no shard to return. | Type and runtime: "The gateway host holds the bot's shards." |
| `client.user.setPresence`, `setActivity`, `setStatus`, `setAFK` | replaced | Sends opcode 3 on every shard (`src/structures/ClientPresence.js:25`). | The broker stores the presence for the gateway host to apply, since only voice reaches a bot host directly (#127). The latest write wins, and publishing names the bot's other enabled workflows that set presence. |
| `Typing`, `Presence`, `VoiceState`, and other event-built structures | works | Built from their dispatch, e.g. `src/structures/Typing.js`. | Present when the workflow subscribes to that event. |

## REST and uploads

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `client.rest.get/post/patch/put/delete` | works | Without the `node` condition, `@discordjs/rest` loads its web build, which sends through global `fetch` (`@discordjs/rest/dist/web.js:1458`). | The broker matches each call to a catalog operation, checks its grant, and adds the token. An uncataloged route is refused with a 403. |
| REST rate-limit queues and retries | replaced | `@discordjs/rest` keeps per-process buckets and retries (`@discordjs/rest/dist/web.js`, `sleep` and `RateLimitError`). | The broker owns the bot's single limiter. The build sets `retries: 0` and waits out a returned 429 within the run's deadline (`packages/isolate/runtime/shim.js:47`). |
| `hashSweepInterval`, `handlerSweepInterval` | replaced | Intervals started in the REST constructor (`@discordjs/rest/dist/web.js:1190`). | Forced to `0`. |
| `new REST()`, `rest.setToken()`, `fetchRecommendedShardCount(token)` | replaced | An authenticated request throws without a token. | Textile's `REST` starts with a placeholder token, and `setToken` is ignored. The broker discards whatever token the isolate sends. |
| REST `version`, `api`, `makeRequest`, `agent` options | refused | The broker accepts only Discord's v10 API (`packages/isolate/src/broker.ts:325`). | Type: only `version: '10'` is allowed. Runtime: the constructor throws "Textile sends REST through its broker; remove `api` and `makeRequest`." |
| `WebhookClient`, `client.fetchWebhook`, `webhook.send` | works | REST on `/webhooks/{id}/{token}`, with the credential in the path (`src/client/WebhookClient.js:43`). | Sent without the bot token; needs the `webhook` family. |
| Buffer and stream uploads (`files`, `AttachmentBuilder`, stickers, soundboard sounds) | works | The web build sends `files` as multipart `FormData` (`@discordjs/rest/dist/web.js:1361-1385`); `resolveFile` reads a Buffer or drains an async iterable (`src/util/DataResolver.js:84-90`). | The broker passes the multipart bodies of operations the catalog marks multipart, up to Textile's 10 MiB request limit (`UPLOAD_LIMIT_BYTES` in `packages/isolate/src/broker.ts`), and replays their files and text fields, such as `payload_json` or a sticker's `name` and `tags`, through `@discordjs/rest`. |
| `Uint8Array`, `Blob`, and `File` uploads (`files`, `AttachmentBuilder`, stickers) | replaced | `resolveFile` throws `ReqResourceType` for anything but a string, Buffer, or async iterable (`src/util/DataResolver.js:105`). | Textile's `MessagePayload.resolveFile` turns them into Buffers first (`packages/isolate/runtime/shim.js`). Soundboard sounds call `resolveFile` directly and still take a Buffer only. |
| URL files (`files: ['https://…']`, `new AttachmentBuilder('https://…')`) | replaced | `resolveFile` fetches the URL and uploads whatever comes back, error pages included (`src/util/DataResolver.js:92-95`). | Textile's `MessagePayload.resolveFile` fetches it through the broker, which checks the host's grant, and throws "Couldn't fetch the attachment" with the broker's reason when the fetch fails. It stops reading past 10 MiB, and keeps the URL's query out of the file name and errors. |
| URL images (`setAvatar('https://…')`, `guild.setIcon('https://…')`) | works | `resolveImage` fetches the URL through the build's `undici`, which is global `fetch` (`packages/workflow-bundle/src/stubs.ts`). | The URL's host needs a grant. |
| Local file paths (`files: ['./a.png']`, `new AttachmentBuilder('./a.png')`) | refused | `resolveFile` falls back to `fs.stat` and `fs.readFile` (`src/util/DataResolver.js:98-102`); an isolate has none of the author's files. | Runtime only, since types can't tell a path from a URL. A message file throws "Workflows have no files, so ./a.png can't be attached." |
| `DiscordAPIError`, `HTTPError`, `RateLimitError` | works | The broker answers in Discord's error shape (`packages/isolate/src/broker.ts:123-163`). | |
| CDN helpers (`rest.cdn`, `user.displayAvatarURL()`) | works | String builders. | Fetching the URL needs no grant: GET requests to Discord's CDN hosts are always allowed. Its URLs are signed and expire, so this reads only what the run already holds a link to. |

## Collectors and `await*`

Each refusal here throws: "Collectors wait for later events, but each event runs in a fresh
isolate. Handle the later event in its own listener, and keep state in KV." The last column
names that listener.

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `Collector`, `MessageCollector`, `ReactionCollector`, `InteractionCollector` | refused | They listen on the client for later events and stop on a `setTimeout` (`src/structures/interfaces/Collector.js:96-97`). | Type: constructors are `Refused`. |
| `channel.createMessageCollector`, `channel.awaitMessages` | refused | `src/structures/interfaces/TextBasedChannel.js:222,245`. | A `messageCreate` listener. |
| `message.createReactionCollector`, `message.awaitReactions` | refused | `src/structures/Message.js:640,662`. | A `messageReactionAdd` listener. |
| `createMessageComponentCollector`, `awaitMessageComponent` on channels, messages, and `InteractionResponse` | refused | `src/structures/interfaces/TextBasedChannel.js:269,289`, `src/structures/Message.js:691,722`, `src/structures/InteractionResponse.js:49`. | An `interactionCreate` listener that routes by `customId`. |
| `interaction.awaitModalSubmit` | refused | `src/structures/interfaces/InteractionResponses.js:448`. | An `interactionCreate` listener checking `isModalSubmit()`. |
| Collector `time` and `idle` expiry | refused | Timers on the collector (`src/structures/interfaces/Collector.js:96-97`). | Store the deadline in KV and check it on the next interaction, or `schedule()` a handler that edits the message at the deadline. |

## Timers and sweepers

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `setTimeout`, `setInterval`, `setImmediate` within a run | works | workerd runs timers while the run is open. | A run lasts at most 30 s for an event and 10 s for a route (`apps/docs/content/workflows.md`). |
| Timers still pending when a run ends | refused | Nothing in memory survives the run. | Runtime only: the run's logs say "N timers were still pending when this run ended and will never fire. Use `schedule()` for later work." |
| Timers in global scope | refused | workerd forbids them at load. | Publishing fails with "Start timers inside a listener; use `schedule()` for recurring work." |
| Sweepers (`sweepers` option, `client.sweepers`) | replaced | `Sweepers` starts intervals (`src/util/Sweepers.js:478`). | Intervals are forced to `0` (`packages/isolate/runtime/shim.js:34-38`). Manual `client.sweepers.sweep*()` calls work on the run's cache. |

## Sharding and `@discordjs/ws`

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `ShardingManager`, `Shard` | refused | They spawn child processes or worker threads (`src/sharding/Shard.js:28-31`). | Type: `Refused`. Runtime: "The gateway host shards the bot's connection; a workflow needs no sharding." |
| `client.shard` (`broadcastEval`, `fetchClientValues`) | refused | Set only under a `ShardingManager` (`src/client/Client.js:106`). | Typed `null`. For bot-wide counts, use `client.guilds.fetch()`. |
| `ShardClientUtil.shardIdForGuildId`, `calculateShardId` | works | Arithmetic (`src/sharding/ShardClientUtil.js:261`). | |
| `client.ws.shards`, `WebSocketShard` | refused | Shards live on the gateway host (`src/client/websocket/WebSocketManager.js:81`). | Type and runtime: "The gateway host holds the bot's shards." `client.ws.status` reads `Ready`. |
| `@discordjs/ws` `WebSocketManager`, `WebSocketShard`, sharding strategies | refused | They open Gateway sockets with `ws`, `zlib`, and `worker_threads` (`@discordjs/ws/dist/index.js`), and the isolate has no token. | The module maps to a stub whose classes are `Refused` and throw on construction. Its enums still work, and the bundle drops `ws`, `zlib`, and `worker_threads`. |

## Voice

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `@discordjs/voice` (`joinVoiceChannel`, `VoiceConnection`, `createAudioPlayer`, `createAudioResource`, `VoiceReceiver`) | refused | It needs UDP, a voice WebSocket, native Opus and DAVE, and a connection that outlives the run (`@discordjs/voice/dist/index.js` requires `dgram`, `ws`, `prism-media`, `@snazzah/davey`). | Every export is `Refused`. Publishing fails: "Voice can't run in a workflow; Textile's bot hosts carry it. Use the voice WebSocket ([Voice](../content/voice.md))." |
| `guild.voiceAdapterCreator`, `client.voice.adapters` | refused | Sends opcode 4 through `guild.shard` (`src/structures/Guild.js:1465-1478`). | Same as `@discordjs/voice`. |
| Voice REST (`member.voice.setChannel/disconnect/setMute/setDeaf`, `guild.voiceStates.fetch`, `channel.setBitrate`, stage instances, `fetchVoiceRegions`) | works | REST calls, e.g. `src/managers/VoiceStateManager.js:48`. | |

## Builders

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `@discordjs/builders` and discord.js's wrappers (`EmbedBuilder`, `ActionRowBuilder`, `ButtonBuilder`, select menus, `ModalBuilder`, `TextInputBuilder`, `SlashCommandBuilder`, `ContextMenuCommandBuilder`, component v2 builders) | works | Pure data with validation; `@discordjs/builders/dist/index.js` requires no I/O modules. | |
| `AttachmentBuilder` | works | Holds a file reference until upload (`src/structures/AttachmentBuilder.js`). | Its file follows the upload rows above. |
| Command registration (`application.commands.set`, `guild.commands.create`) | works | REST (`src/managers/ApplicationCommandManager.js`). | A workflow lists its commands in the Client's `commands` option, which Textile adds, and enabling it registers them. These calls work from a script or a listener; `clientReady` never fires. |

## Formatters

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `@discordjs/formatters` (`bold`, `codeBlock`, `time`, `TimestampStyles`, mentions, links, `escapeMarkdown`) | works | String functions; the package requires only `discord-api-types`. | |
| discord.js's deprecated `Formatters` | works | Wraps the formatters with `node:util`'s `deprecate` (`src/util/Formatters.js:3`), which `nodejs_compat` provides. | |

## Collection

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| `Collection` from `discord.js` or `@discordjs/collection` | works | A `Map` subclass with no I/O. | Every `@discordjs/collection` import maps to discord.js's own copy, so `instanceof` holds across packages (`packages/workflow-bundle/src/stubs.ts`). discord.js pins 1.5.3 (`discord.js/package.json`), while `@discordjs/rest` uses 2.1.1. |

## Utility exports

| API | Verdict | Why | Under `discordjs_compat` |
| --- | --- | --- | --- |
| Bit fields (`PermissionsBitField`, `IntentsBitField`, …), enums, `Events`, `Partials`, `Colors`, `Routes`, and `discord-api-types` re-exports | works | Constants and pure classes (`src/util/`). | |
| `SnowflakeUtil`, `DiscordSnowflake` | works | Pure. | |
| `resolveColor`, `parseEmoji`, `discordSort`, `verifyString` | works | Pure (`src/util/Util.js:102,284`). | |
| `cleanContent` | works | Resolves mentions from cache (`src/util/Util.js:361`). | Names what the run's cache holds. |
| `Options` defaults | works | Plain objects (`src/util/Options.js:209`). | |
| `@discordjs/util` (`lazy`, `isJSONEncodable`, `calculateShardId`, `range`, `polyfillDispose`, `getUserAgentAppendix`) | works | Pure (`@discordjs/util/dist/index.js:23-33`). | |
| `GatewayRateLimitError` | replaced | Thrown only by opcode 8 member fetches (`src/managers/GuildMemberManager.js:287`). | REST-mapped member fetches report a 429 as `RateLimitError`. The export stays for `instanceof`. |
| `version` | works | The upstream discord.js version. | `compatibility_date` pins it per revision. |

## Decisions

- **Seeded caches.** The gateway host keeps each bot's guilds, roles, channels, emoji, the
  members events show, and recent messages, within a memory bound per bot (`GATEWAY_CACHE_BYTES`,
  4 MiB by default; `0` turns it off), evicting the least recent messages, then members, then
  guilds. It sends the event's slice with each event, and never keeps presences. Each workflow
  gets only what discord.js would cache with its intents: guild state and the bot's own member
  under `Guilds`, another cached member under `GuildMembers`, and an old message's content as
  `MessageContent` allows. Bot hosts from before slices never receive one. Workflows must
  handle a missing slice either way: the seeded guild can be absent, and then the manager's
  `fetch()` gets it over REST.
- **Cache per bot.** Discord assigns a guild to shard `(guild_id >> 22) % shard_count`, which
  follows the guild's creation time, not anything that groups related guilds. Each bot keeps its
  own cache.
- **Presence.** The latest write wins. Publishing tells the publisher, human or agent, which
  other enabled workflows of the bot also set presence.
- **Lifecycle listeners.** A `clientReady` or shard lifecycle listener publishes with a warning.
- **Discord's CDN.** GET requests to Discord's CDN hosts need no grant.
- **Scheduling.** `schedule(when, handler, payload)` replaces timers that outlive a run. A cron
  string repeats; a duration or `Date` runs once. Each fire calls the handler in a fresh isolate
  with the payload, which must be plain data, and `unschedule(id)` cancels it. TypeScript can't
  tell an exported function from an inline one, so publishing checks instead: the handler must
  be a top-level export, and any other handler fails the publish at its line. `textile check`
  runs the same rule locally. Timers still pending when a run ends log a warning that points to
  `schedule()`.

## What changes in `unsupported.ts`

1. Done (#107): a collector's name only warns at publish, since `archive.awaitMessages()` may be
   the workflow's own. discord.js's collectors throw as a run makes one.
2. Refuse `@discordjs/voice`, `@discordjs/ws`'s managers, `ShardingManager`, and `Shard` by
   module, from the bundle's import graph (esbuild's metafile) instead of names, so a dependency
   that imports them is caught too.
3. Treat the file as a fast lint, not the boundary. The compat types and runtime errors are
   authoritative, so a check here never needs to be exhaustive.
