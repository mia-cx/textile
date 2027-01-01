-- The application commands a revision declares in its Client's `commands` option, as publishing found them: a JSON array
-- of `DeclaredCommand` (src/commands.ts). A revision from before this declares none.
ALTER TABLE workflow_revisions ADD COLUMN commands TEXT NOT NULL DEFAULT '[]';

-- What workflows registered with Discord: each row one global command as Discord last took it. Enabling compares a
-- revision's commands with these, so it registers only what changed, and removes only what its workflow registered. By
-- the workflow's name, so a row outlives a deleted workflow until Discord removed its command.
CREATE TABLE registered_commands (
  bot_id TEXT NOT NULL,
  type INTEGER NOT NULL,
  name TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  -- Discord's ID for it.
  id TEXT NOT NULL,
  -- The command as it was sent, JSON.
  command TEXT NOT NULL,
  PRIMARY KEY (bot_id, type, name)
);
