-- Each bot's workflow secrets, by name. `sealed_value` is a token vault envelope, never plaintext: only bot hosts hold
-- the key that opens it. `set_at` is when it was last set.
CREATE TABLE workflow_secrets (
  bot_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sealed_value TEXT NOT NULL,
  set_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, name)
);

-- The secret names a revision declares, as a JSON array. Its runs read only these.
ALTER TABLE workflow_revisions ADD COLUMN secrets TEXT NOT NULL DEFAULT '[]';
