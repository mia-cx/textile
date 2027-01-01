-- The GitHub repositories that may deploy to a bot from Actions, without a Textile login. What a person trusted, and who
-- did, is only in `seal`, under a key storage doesn't hold (src/repositories.ts), so nobody who writes here can make one
-- up or widen it. The rest narrows it: the numeric IDs GitHub gave the repository and its owner, pinned by its first
-- deploy, so another repository that takes the name later is refused.
CREATE TABLE trusted_repositories (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  -- `owner/name` in lower case, only to find the entries worth opening. The seal decides.
  repository TEXT NOT NULL,
  seal TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  -- Null until its first deploy.
  repository_id TEXT,
  owner_id TEXT,
  last_used_at INTEGER
);
CREATE INDEX trusted_repositories_bot ON trusted_repositories (bot_id, repository);

-- The GitHub tokens trusted repositories used, by their `jti`, kept until they expire: each works once.
CREATE TABLE used_repository_tokens (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX used_repository_tokens_expiry ON used_repository_tokens (expires_at);

-- The repository and commit a deploy from GitHub came from, as `owner/name@sha`. Null for everything else.
ALTER TABLE workflow_revisions ADD COLUMN from_commit TEXT;
ALTER TABLE workflow_changes ADD COLUMN from_commit TEXT;

-- The repository that made the workflow, as `owner/name`, for as long as nobody else published to it or disabled it. Its
-- deploys may enable the workflow while nothing runs. Kept here, since old revisions, which would say so too, go.
ALTER TABLE workflows ADD COLUMN deployed_by TEXT;
