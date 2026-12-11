---
"@textile/auth-server": minor
"@textile/web": minor
---

A bot's change log records every change to it, not only workflow changes: secrets set and deleted, stored values set and deleted, schedules cancelled, database writes, and its token set from the dashboard. Each entry names what it touched, never a value: a secret's name, a value's key, a schedule's handler, or a write's statement and table, such as `INSERT INTO scores`. Every entry also records whether it came from an agent or the dashboard. The bot's dashboard page lists them all under Recent changes, as sentences that say where each came from, and `discord_workflow_list` returns them as its `changes`.
