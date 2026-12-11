-- Where each change came from, an agent or the dashboard, and what it touched besides a workflow:
-- a secret's name, a stored value's key, a schedule's handler, a database write's statement and
-- table. Never a value. A change to the whole bot, such as to a secret or its token, has an empty
-- workflow name. Changes from before have neither.
ALTER TABLE workflow_changes ADD COLUMN via TEXT;
ALTER TABLE workflow_changes ADD COLUMN subject TEXT;
