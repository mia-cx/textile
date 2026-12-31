-- When reading each bot's team from Discord was last tried, whether or not it worked. A read that keeps failing, as while
-- Discord limits the bot, then waits its turn behind the others instead of being the first tried on every page. A bot
-- whose first read hasn't worked yet has a row with a `checked_at` of 0, which no team read is ever as old as.
ALTER TABLE bot_team_checks ADD COLUMN tried_at INTEGER NOT NULL DEFAULT 0;
