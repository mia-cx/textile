---
"@textile/server": patch
---

A workflow no longer answers one event twice when bot hosts lose touch with each other for a moment, or when another host takes over a crashed one's connection and Discord sends its last events again.
