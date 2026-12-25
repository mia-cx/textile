---
"@textile/server": patch
---

A bot host's regular check with storage is one request instead of five, and one Durable Object request instead of four. Each host makes one every five seconds, busy or not, so an idle pair of hosts makes about 35,000 requests a day instead of 173,000. A check waits at most three seconds for D1, and extends the host's leases either way, so a D1 that hangs no longer costs running bots their shards. A bot whose shards started just before the call that brought it online finished no longer stays offline. Deploy the storage Worker before the bot hosts: they need its new `checkIn` call, and hosts from before keep working.
