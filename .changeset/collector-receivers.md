---
"@textile/server": patch
"@textile/bundler": patch
---

Publishing refuses collectors and `awaitMessages` only on discord.js's own objects. A workflow whose own code has a method or class of the same name, such as `archive.awaitMessages()`, now publishes.
