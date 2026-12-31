-- Whether a person keeps the bot online from the dashboard. It then stays online without agent calls, as a bot with
-- enabled workflows does, until they let it go offline. A replaced token leaves it as it was.
ALTER TABLE bots ADD COLUMN kept_online INTEGER NOT NULL DEFAULT 0;
