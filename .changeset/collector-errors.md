---
"@textile/server": minor
"@textile/auth-server": minor
"@textile/dispatch": minor
"@textile/bundler": minor
---

discord.js's collectors, `awaitMessages`, `awaitReactions`, `awaitMessageComponent`, and `awaitModalSubmit` throw as soon as a workflow or script makes one, in an npm package too, instead of waiting for events that never come. The run's log says to handle the later event in its own listener. Publishing now warns about their names instead of refusing them, so a workflow with its own `archive.awaitMessages()` publishes.
