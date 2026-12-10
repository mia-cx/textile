-- `token_mark` is the SHA-256 of a bot's token, base64url, so central can tell an agent call with the stored token from
-- one with a new token without opening the vault. Null for tokens stored before it, until their next store.
ALTER TABLE bots ADD COLUMN token_mark TEXT;

-- Agent calls that need a bot host to bring their bot online: a new token, or a bot that is offline. `handoff` is the
-- token sealed for bot hosts. A bot host takes each request, deleting it, and brings the bot online.
CREATE TABLE bot_requests (
  bot_id TEXT PRIMARY KEY,
  handoff TEXT NOT NULL
);
