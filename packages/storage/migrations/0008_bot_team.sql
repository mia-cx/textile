-- Who Discord says manages each bot, as its application's owner or a member of its team, and with what role: `manage`
-- for the owner and Admin or Developer members, `view` for Read-only ones. Read from Discord with the bot's token and
-- replaced whole each time, so someone who leaves the team loses access at the next check.
CREATE TABLE bot_team (
  bot_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('manage', 'view')),
  PRIMARY KEY (bot_id, user_id)
);
CREATE INDEX bot_team_user ON bot_team (user_id);

-- When each bot's team was last read from Discord.
CREATE TABLE bot_team_checks (
  bot_id TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL
);
