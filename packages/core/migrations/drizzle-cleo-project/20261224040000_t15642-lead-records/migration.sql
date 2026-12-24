-- T15642 (epic T15641): durable lead intent. One append-only row per standing
-- directive, and one per retirement. The current set is every directive row that
-- no other row supersedes, so rows from two devices merge as a union.
CREATE TABLE tasks_lead_records (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  task_id TEXT REFERENCES tasks_tasks(id) ON DELETE SET NULL,
  body_json TEXT NOT NULL,
  supersedes TEXT,
  session_id TEXT,
  agent TEXT,
  office_epoch INTEGER,
  created_at TEXT NOT NULL CHECK ("created_at" IS NULL OR "created_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  uid TEXT
);
--> statement-breakpoint
CREATE INDEX idx_tasks_lead_records_task_id ON tasks_lead_records(task_id);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tasks_lead_records_uid ON tasks_lead_records(uid);
