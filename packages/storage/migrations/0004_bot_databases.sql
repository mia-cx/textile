-- Each bot's own D1 database, which the dispatch Worker creates through Cloudflare's API the first time one of its
-- workflows declares it, and binds to that bot's user Workers as `DB`. `database_id` is the database's UUID on Cloudflare.
-- It outlives the bot's workflows: deleting them all keeps the data.
CREATE TABLE bot_databases (
  bot_id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Whether a revision declares the bot's database, which its user Worker then binds as `DB`.
ALTER TABLE workflow_revisions ADD COLUMN database INTEGER NOT NULL DEFAULT 0;
