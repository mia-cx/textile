---
"@textile/server": patch
"@textile/dispatch": patch
---

A scheduled run is no longer lost when Discord can't be reached, or the bot goes offline, just as it falls due. And enabling a workflow that was deleted and published again under the same name meanwhile is refused, rather than enabling the new one unchecked.
