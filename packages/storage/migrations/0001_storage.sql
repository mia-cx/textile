-- Everything bot hosts store except shard leases and Gateway sessions, which the State Durable Object holds.
-- Times are milliseconds since the epoch; JSON columns hold JSON text.

-- Bots whose tokens the platform holds. `sealed_token` is a token vault envelope, never plaintext. A bot is online
-- while `online_until` is set: every bot host runs its share of its `shard_count` shards against `gateway_url`.
-- `rejected_code` is the close code Discord refused the token with, so it stays offline until the token changes.
CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  sealed_token TEXT NOT NULL,
  shard_count INTEGER,
  gateway_url TEXT,
  online_until INTEGER,
  rejected_code INTEGER,
  presence TEXT
);

-- A bot's named workflow. `enabled_revision` is the revision that runs, null while disabled, and `schedule_cursor`
-- the instant its schedules have fired up to.
CREATE TABLE workflows (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  name TEXT NOT NULL,
  latest_revision INTEGER NOT NULL,
  enabled_revision INTEGER,
  schedule_cursor INTEGER,
  UNIQUE (bot_id, name)
);

-- Immutable revisions.
CREATE TABLE workflow_revisions (
  workflow_id TEXT NOT NULL REFERENCES workflows (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  source TEXT NOT NULL,
  packages TEXT NOT NULL,
  grants TEXT NOT NULL,
  events TEXT NOT NULL,
  intents INTEGER NOT NULL,
  route INTEGER NOT NULL,
  schedules TEXT NOT NULL,
  published_by TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, revision)
);

-- A revision's bundle in order, in parts because a D1 row holds at most 2 MB. No parts, no bundle.
CREATE TABLE workflow_bundle_parts (
  workflow_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  part INTEGER NOT NULL,
  data TEXT NOT NULL,
  -- The part's size as JSON, as D1 returns it, in UTF-8 bytes.
  bytes INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, revision, part),
  FOREIGN KEY (workflow_id, revision)
    REFERENCES workflow_revisions (workflow_id, revision) ON DELETE CASCADE
);

-- Every workflow change and who made it. No foreign key, so a deleted workflow's history stays.
CREATE TABLE workflow_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  action TEXT NOT NULL,
  revision INTEGER,
  actor_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX workflow_changes_bot_id ON workflow_changes (bot_id, id);

-- Each workflow's key-value state, kept across revisions and deleted with the workflow.
CREATE TABLE workflow_kv (
  workflow_id TEXT NOT NULL REFERENCES workflows (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (workflow_id, key)
);

-- What each run did. Pruned by age and count.
CREATE TABLE workflow_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id TEXT NOT NULL REFERENCES workflows (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  event TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error TEXT,
  logs TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL
);
CREATE INDEX workflow_runs_workflow_id ON workflow_runs (workflow_id, id);
CREATE INDEX workflow_runs_finished_at ON workflow_runs (finished_at);

-- People who opted out of voice relay by one bot in one server, or by every bot everywhere. Only the IDs.
CREATE TABLE voice_opt_outs (
  bot_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (bot_id, guild_id, user_id)
);
CREATE TABLE voice_global_opt_outs (
  user_id TEXT PRIMARY KEY
);
