---
"@textile/server": minor
"@textile/web": minor
---

Workflows can schedule later work with `schedule(when, handler, payload)` from `textile`, for temporary bans, reminders, and timed votes. `when` is a duration, a `Date`, or a cron string, which repeats; each firing calls the top-level export `handler` with `payload` in a fresh run, once, on bot hosts and on the dispatch Worker alike. `unschedule(id)` cancels one. Publishing fails on a handler that isn't a top-level export and names it. A bot has at most 1,000 schedules pending, each payload at most 8 KiB, and `discord_workflow_list` shows them. A run that ends with timers still waiting logs a warning pointing to `schedule()`. Storage needs migration `0005_workflow_schedules.sql`.
