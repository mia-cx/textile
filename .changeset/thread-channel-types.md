---
"@textile/server": patch
"@textile/dispatch": patch
---

Events in threads reach workflows with a thread, not a text channel. Bot hosts now send the type of an event's channel, even to a workflow without the `Guilds` intent, so a reaction's `message.channel.isThread()` is right. When the bot host doesn't know the type yet, the channel is partial, and fetching it gives the right kind of channel.
