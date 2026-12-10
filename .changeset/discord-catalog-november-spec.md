---
"@textile/server": minor
"@textile/web": patch
---

The Discord catalog follows Discord's API as of 24 November 2026. It adds the routes that read a member's or role's computed permissions in a server or channel, and the routes that add and remove an invite's target users. Editing a thread's name, archive state, or auto-archive duration now needs Send Messages in Threads, as Discord requires. The docs show how to grant role, overwrite, webhook, and application emoji operations, and list the operations scripts and workflows can't call.
