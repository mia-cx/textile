---
"@textile/server": patch
"@textile/auth-server": patch
---

The API tools describe and check the request body of every operation. 53 of them, such as `bulk_delete_messages` and `update_guild_member`, had no schema before. The tools also stop refusing bodies Discord accepts: permissions as strings like `"8"` when creating a role or a command, timestamps without a time zone, and links with letters outside ASCII.
