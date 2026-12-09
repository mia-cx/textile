-- Everyone who signed in on textile.cx, kept to send each one email when they get access.
CREATE TABLE waitlist (
  discord_user_id TEXT PRIMARY KEY,
  -- Null when Discord gave no email.
  email TEXT,
  -- Unix milliseconds of their first sign-in.
  signed_up_at INTEGER NOT NULL
);
