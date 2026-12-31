-- The bots each agent may act as with the tokens Textile stores, as a JSON array of application IDs: those its person
-- chose at consent, written with the grant and never changed after. It's a limit, not access by itself: Discord must
-- still name the person as managing the bot at each request. Empty for an agent connected before, which sends its bot's
-- token with each request instead. `client_grant_bots` is separate: the bots an agent has used, whichever way.
ALTER TABLE client_grants ADD COLUMN bots TEXT NOT NULL DEFAULT '[]';
