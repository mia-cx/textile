---
"@textile/server": minor
---

Workflows start each event with what the bot host's Gateway cache held for it: the event's guild with its roles, its channel and a thread's parent, the member who acted, and for `messageUpdate` and `messageDelete` the message as it was. So `member.permissions`, `guild.roles.cache`, `message.channel.name`, and a deleted message's content work without a fetch, on bot hosts and on the dispatch Worker. Without `MessageContent`, an old message's content follows the rule for new messages, and presences are never cached. Bot hosts keep up to `GATEWAY_CACHE_BYTES` per bot (4 MiB by default, `0` turns it off) and the last 50 messages per channel, evicting the least recent messages, then members, then guilds. Anything outside the slice is still fetched over REST, and listeners must handle a missing slice.
