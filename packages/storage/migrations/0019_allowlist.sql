-- The Discord user IDs central's allowlist names, as a JSON array, for the bot hosts and the broker to check open voice
-- and agent sockets against. Central's own setting stays the only list anyone edits: central writes it here each
-- minute, and before it opens a socket. No row means central hasn't yet, so nobody is taken off it.
CREATE TABLE allowlist (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  user_ids TEXT NOT NULL
);
