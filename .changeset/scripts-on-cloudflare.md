---
"@textile/server": minor
---

With `WORKFLOW_DISPATCH_URL`, bot hosts also run `discord_script_run` scripts and publish-time probes on the dispatch Worker, each in a user Worker uploaded for the run and deleted after it, so they run no agent code at all. Scripts keep their grants, their refused calls, and one-at-a-time per bot. Without the setting, nothing changes.
