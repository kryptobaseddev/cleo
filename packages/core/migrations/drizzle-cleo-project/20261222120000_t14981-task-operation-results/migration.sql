CREATE TABLE tasks_task_operation_results (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  response_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  uid TEXT
);
--> statement-breakpoint
CREATE INDEX idx_tasks_task_operation_results_expires_at ON tasks_task_operation_results(expires_at);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tasks_task_operation_results_uid ON tasks_task_operation_results(uid);
