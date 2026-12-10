---
"@textile/server": minor
---

Workflows can listen for every discord.js event a Gateway dispatch produces, each under its intent: roles, channels, threads, bans, audit log entries, invites, scheduled events, AutoMod, polls, presences, stage instances, soundboard sounds, webhooks, integrations, entitlements and subscriptions among them. `guildCreate` fires for each guild whenever the bot's Gateway session starts afresh, with its voice states under `GuildVoiceStates`, so a workflow can settle state it keeps. The bot's own presence, audit log entries and AutoMod-blocked messages no longer reach its workflows. The docs list the events left out, such as `ready` and the shard lifecycle, and why.
