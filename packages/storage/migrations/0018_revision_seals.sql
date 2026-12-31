-- What a revision is and may do, sealed as it was published under a key storage doesn't hold (src/terms.ts). NULL for
-- one published before revisions were sealed.
ALTER TABLE workflow_revisions ADD COLUMN seal TEXT;
