-- The bots each agent may act as with the tokens Textile stores, as a JSON array of application IDs: those its person
-- chose at consent, written with the grant and never changed after. It's a limit, not access by itself: Discord must
-- still name the person as managing the bot at each request. Empty for an agent connected before, which sends its bot's
-- token with each request instead. `client_grant_bots` is separate: the bots an agent has used, whichever way.
ALTER TABLE client_grants ADD COLUMN bots TEXT NOT NULL DEFAULT '[]';

-- Whether an agent acting as the bot without its token asked for it, so it comes online on its stored token even though
-- nothing holds it online. A request with neither this nor a `handoff` counts only while the bot is still held.
ALTER TABLE bot_requests ADD COLUMN by_agent INTEGER NOT NULL DEFAULT 0;
