-- The application commands a revision declares in its Client's `commands` option, as publishing found them: a JSON array
-- of `DeclaredCommand` (src/commands.ts). A revision from before this declares none.
ALTER TABLE workflow_revisions ADD COLUMN commands TEXT NOT NULL DEFAULT '[]';

-- What workflows registered with Discord: each row one global command. Enabling sends Discord a revision's commands that
-- differ from these, and every change to a bot's workflows removes those no enabled workflow declares.
CREATE TABLE registered_commands (
  bot_id TEXT NOT NULL,
  type INTEGER NOT NULL,
  name TEXT NOT NULL,
  -- Discord's ID for it, null until Discord gave one.
  id TEXT,
  -- The command as Discord last took it, JSON. Null from before Discord is asked to change or remove it until its answer
  -- is stored, so a row left null says that Discord's side is unknown.
  command TEXT,
  -- While `command` is null, when a change first asked Discord for it, if one did: a command of this name that Discord
  -- made before then, or after that change ended, isn't a workflow's.
  asked_at INTEGER,
  PRIMARY KEY (bot_id, type, name)
);
-- A command renamed outside Textile keeps its ID, and belongs to the name it was last registered under.
CREATE UNIQUE INDEX registered_commands_id ON registered_commands (bot_id, id);
