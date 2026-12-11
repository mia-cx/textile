---
"@textile/server": patch
---

A workflow's `voiceStateUpdate` listener gets the member's voice state from before the event, so `oldState.channelId` is the channel they left or moved from, on bot hosts and on the dispatch Worker. The bot host caches each guild's voice states within its per-bot cache limit, including those a shard sees after resuming a session without the guild itself, so after a resume only a member's first update has an empty old state. A workflow with `GuildVoiceStates` gets the voice state of the member who acted on any event, so `member.voice.channel` works without a fetch when the bot host has the channel. A workflow without `GuildVoiceStates` gets no cached voice states.
