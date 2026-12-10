-- Work a workflow's code scheduled with `schedule()`: call top-level export `handler` with `payload`, JSON, at `due_at`.
-- `cron` repeats it, moving `due_at` to its next firing; a one-off has none and is deleted as it fires. Whoever moves
-- or deletes the row at its `due_at` fires it, so it fires once however many processes look.
CREATE TABLE workflow_schedules (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows (id) ON DELETE CASCADE,
  handler TEXT NOT NULL,
  payload TEXT NOT NULL,
  cron TEXT,
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX workflow_schedules_due_at ON workflow_schedules (due_at);
CREATE INDEX workflow_schedules_workflow_id ON workflow_schedules (workflow_id, due_at);
