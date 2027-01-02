-- How much Textile was used, as totals: one row per UTC day (`YYYY-MM-DD`) and metric (`UsageMetric`, src/usage.ts).
-- Only numbers: nothing here may name a person, bot, server, or workflow.
CREATE TABLE usage_days (
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  value INTEGER NOT NULL,
  PRIMARY KEY (day, metric)
);
-- A day's publishes are counted without reading every change ever made.
CREATE INDEX workflow_changes_published ON workflow_changes (at) WHERE action = 'publish';
