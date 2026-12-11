-- Who brought each bot to Textile: a signed-in person whose agent or CLI called with the bot's token, and that token's
-- mark. A link grants the dashboard only while its mark is the bot's stored `token_mark`, so replacing the token lapses
-- every link made with the old one until its person calls with the new token.
CREATE TABLE bot_links (
  user_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  token_mark TEXT NOT NULL,
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, bot_id)
);
