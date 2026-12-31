-- The features a revision declares with `defineSettings`, as publishing found them: a JSON array of `Feature`
-- (src/index.ts), which the settings panels are drawn from. A revision from before this lists none until it's published
-- again.
ALTER TABLE workflow_revisions ADD COLUMN settings TEXT NOT NULL DEFAULT '[]';
