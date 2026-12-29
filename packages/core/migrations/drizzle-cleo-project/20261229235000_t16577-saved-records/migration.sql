-- T16577 (epic T16576): what an agent saved about its present state. Rows are
-- never updated: a newer revision names the one it takes the place of. The table
-- is local only, so today's sync neither captures nor uploads a row of it.
CREATE TABLE tasks_saved_records (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  source TEXT NOT NULL,
  revision INTEGER NOT NULL,
  supersedes TEXT,
  digest TEXT NOT NULL,
  text TEXT NOT NULL,
  links_json TEXT NOT NULL,
  parts_json TEXT NOT NULL,
  origin_json TEXT NOT NULL,
  visibility TEXT NOT NULL,
  project_id TEXT,
  task_id TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL CHECK ("created_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*')
);
--> statement-breakpoint
CREATE INDEX idx_tasks_saved_records_chain ON tasks_saved_records(kind, agent, source, revision);
--> statement-breakpoint
CREATE INDEX idx_tasks_saved_records_created_at ON tasks_saved_records(kind, created_at);
