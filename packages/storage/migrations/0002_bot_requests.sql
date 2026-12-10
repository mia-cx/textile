-- `token_mark` is the SHA-256 of a bot's token, base64url, so central can tell an agent call with the stored token from
-- one with a new token without opening the vault. Null for tokens stored before it, until a bot host backfills it.
ALTER TABLE bots ADD COLUMN token_mark TEXT;

-- Bots waiting for a bot host to bring them online: an agent call with a new token, or for a bot that is offline, with
-- `handoff` the call's token sealed for bot hosts; or a workflow enabled for an offline bot, with `handoff` null, to run
-- on its stored token. A bot host takes each request, deleting it, and brings the bot online.
CREATE TABLE bot_requests (
  bot_id TEXT PRIMARY KEY,
  handoff TEXT
);
