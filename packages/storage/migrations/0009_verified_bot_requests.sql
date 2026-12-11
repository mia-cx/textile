-- Whether a waiting request's token was checked with Discord as its bot's before it was queued, as a token brought to
-- the dashboard is. An unchecked call, such as an agent's still holding a token since reset, never replaces a checked
-- request before a bot host takes it, so the checked token isn't lost to one Discord will refuse.
ALTER TABLE bot_requests ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;
