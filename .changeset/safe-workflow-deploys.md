---
"@textile/server": minor
"@textile/auth-server": minor
"@textile/web": patch
---

Where workflows run on Workers for Platforms, `discord_workflow_enable` uploads the revision's user Worker before switching to it, including when rolling back to an earlier revision. When the upload fails, the error says why and the revision that ran before keeps running. Disabling or deleting a workflow deletes its user Workers at once, and a replaced revision's Worker goes five minutes after it was replaced; the hourly sweep stays as the backstop. Each workflow keeps its 30 most recent revisions and the one it runs: publishing past that deletes the oldest, with its bundle, and an older revision goes once another is enabled or the workflow is disabled.
