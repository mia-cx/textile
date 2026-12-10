-- Whether a revision carries a Discord Activity's static files, which its user Worker serves as static assets.
ALTER TABLE workflow_revisions ADD COLUMN activity INTEGER NOT NULL DEFAULT 0;

-- A revision's Activity files, as one JSON array of `{ path, contentType, base64 }`, cut into pieces that each fit a
-- D1 row, as `workflow_bundle_parts` holds its bundle. The dispatch Worker reads them to upload its user Worker.
CREATE TABLE workflow_activity_parts (
  workflow_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  part INTEGER NOT NULL,
  data TEXT NOT NULL,
  -- The part's size as JSON, as D1 returns it, in UTF-8 bytes.
  bytes INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, revision, part),
  FOREIGN KEY (workflow_id, revision)
    REFERENCES workflow_revisions (workflow_id, revision) ON DELETE CASCADE
);
