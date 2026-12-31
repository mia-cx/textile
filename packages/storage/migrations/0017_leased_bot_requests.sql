-- Until when a bot host has a waiting request to itself. The host deletes the request once the bot's token is stored or
-- refused for good. If it stops or fails first, another host takes the request after this time, so a token someone
-- brought isn't lost with the host that was checking it. 0 for a request no host has taken since it last changed.
ALTER TABLE bot_requests ADD COLUMN taken_until INTEGER NOT NULL DEFAULT 0;
