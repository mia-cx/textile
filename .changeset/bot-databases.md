---
"@textile/server": minor
---

Each bot can have a D1 database that its workflows share. A workflow published with `database: true` uses it as `db` from `textile`, with D1's API, and `db.batch()` commits its statements together or not at all. Textile creates the database the first time such a workflow is enabled. The new `discord_database_query` tool runs SQL against it: reads at once, writes only with a preview token for that exact statement. The database needs workflows to run on Workers for Platforms; elsewhere, `db` throws and says so.
