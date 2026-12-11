---
"@textile/server": patch
---

A workflow's `voiceStateUpdate` listener gets the member's voice state from before the event, so `oldState.channel` is the channel they left or moved from, on bot hosts and on the dispatch Worker. The bot host caches each guild's voice states within its per-bot cache limit, and a workflow with `GuildVoiceStates` gets the voice state of the member who acted on any event, so `member.voice.channel` works without a fetch. A workflow without `GuildVoiceStates` gets no cached voice states.
