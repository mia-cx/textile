---
"@textile/auth-server": minor
"@textile/web": minor
---

The dashboard opens a bot's database at `/dashboard/<bot>/database`: its tables, how each was made, and their rows 50 at a time, with a SQL console below. A read answers at once. A write answers with a preview of exactly what will run and against which database, and runs only when its manager confirms it with the preview's token, as `discord_database_query` does, so nothing changes by accident. Refusals, including SQL errors, show in the database's own words.
