-- The agents each person connected: one row per consent, whose ID every credential the auth server issues for it
-- carries. Central looks it up on each request, so setting `revoked_at` refuses the agent's next one, and bot hosts look
-- it up again while the agent has a voice socket open. The client chose its own name when it registered, so the name is
-- untrusted. A row goes 31 days after its last use, once its refresh token has lapsed, unless a kept workflow revision
-- names it.
CREATE TABLE client_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- Written at most once a minute. Null until the client first redeems its code.
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX client_grants_user ON client_grants (user_id);

-- Which bots each agent has called Textile as.
CREATE TABLE client_grant_bots (
  grant_id TEXT NOT NULL REFERENCES client_grants (id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  PRIMARY KEY (grant_id, bot_id)
);

-- The client grant that published each revision. Null for one published before grants were, or without one.
ALTER TABLE workflow_revisions ADD COLUMN published_grant TEXT;
CREATE INDEX workflow_revisions_published_grant ON workflow_revisions (published_grant)
  WHERE published_grant IS NOT NULL;
