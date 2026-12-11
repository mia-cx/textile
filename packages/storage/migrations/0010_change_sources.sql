-- Where each change came from, an agent or the dashboard, and what it touched besides a workflow:
-- a secret's name, a stored value's key, a schedule's handler, a database write's statement and
-- table. Never a value. A change to the whole bot, such as to a secret or its token, has an empty
-- workflow name. Changes from before have neither.
ALTER TABLE workflow_changes ADD COLUMN via TEXT;
ALTER TABLE workflow_changes ADD COLUMN subject TEXT;

-- Who brought each token Discord accepted for a bot, while a bot host has yet to store it. Storing
-- it logs the token change as theirs, once; a token never stored logs nothing.
CREATE TABLE pending_token_changes (
  bot_id TEXT NOT NULL,
  token_mark TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  via TEXT NOT NULL,
  PRIMARY KEY (bot_id, token_mark)
);
