-- The links people join Textile by. A person's own has `made_by`, and a new row each time they replace it; one the owner
-- made has a `name` instead. A row outlives its link, so the link can say why it stopped working.
CREATE TABLE invite_links (
  code TEXT PRIMARY KEY,
  made_by TEXT,
  name TEXT UNIQUE,
  -- How many people may join through it. Null for a person's own, whose invites `INVITES_PER_PERSON` counts across every
  -- link they had (src/invites.ts).
  max_people INTEGER,
  made_at INTEGER NOT NULL,
  -- Null for one without an end date.
  ends_at INTEGER,
  -- When it was replaced or turned off.
  stopped_at INTEGER,
  CHECK ((made_by IS NULL) = (name IS NOT NULL) AND (name IS NULL) = (max_people IS NULL))
);
-- One working link per person.
CREATE UNIQUE INDEX invite_links_own ON invite_links (made_by) WHERE stopped_at IS NULL;

-- Everyone who joined by invite, who has access until `removed_at`, and everyone removed. A removed person's row stays,
-- since it is what keeps another invite from letting them in.
CREATE TABLE invited_people (
  user_id TEXT PRIMARY KEY,
  -- Both null for someone removed who never joined by invite.
  code TEXT REFERENCES invite_links (code),
  joined_at INTEGER,
  removed_at INTEGER
);
CREATE INDEX invited_people_code ON invited_people (code);
