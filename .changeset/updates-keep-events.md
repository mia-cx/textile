---
"@textile/dispatch": patch
"@textile/server": patch
---

Updating a workflow no longer drops events or scheduled work that were waiting their turn: they run on the new revision, and runs that had started finish. Enabling a revision that has just been deleted is refused, and the one that runs keeps running.
