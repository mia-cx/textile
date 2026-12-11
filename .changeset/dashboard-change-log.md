---
"@textile/auth-server": minor
"@textile/web": minor
---

A bot's change log records every change to it, not only workflow changes: secrets set and deleted, stored values set and deleted, schedules cancelled, database writes, and token changes. Each entry names what it touched, never a value: a secret's name, a value's key, a schedule's handler, or a write's statement and table, such as `INSERT INTO scores`. Every entry also records whether it came from an agent or the dashboard. A token change is logged once a bot host stores a token Discord accepted in place of another, as the change of whoever brought it first. A database query is logged only when D1 reports it changed the database, and deleting a key that's already gone logs nothing. The bot's dashboard page lists every entry under Recent changes, as sentences that say where each came from, and `discord_workflow_list` returns them as its `changes`.
