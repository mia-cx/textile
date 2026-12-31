-- Whether someone runs the workflow on their own computer with `textile dev`, so a run asks the bot's `Bot` object for
-- that computer first. It holds the socket and has the last word: a mark left behind costs a run one question.
ALTER TABLE workflows ADD COLUMN developed INTEGER NOT NULL DEFAULT 0;
