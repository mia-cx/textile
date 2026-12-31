---
"@textile/auth-server": minor
"@textile/server": minor
"@textile/web": minor
---

A bot that receives voice can say in its notice how it uses the audio, with `notice` on `discord_voice_join`. Without one, the notice now says that the bot doesn't describe its use and what that could be. When someone deletes the notice, the bot stops receiving within about 15 seconds. Receiving now also needs Read Message History in the voice channel, to check that the notice is still up.
