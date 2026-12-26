CREATE TABLE tasks_task_operation_results (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  response_json TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK ("expires_at" IS NULL OR "expires_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  created_at TEXT NOT NULL CHECK ("created_at" IS NULL OR "created_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  updated_at TEXT NOT NULL CHECK ("updated_at" IS NULL OR "updated_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  uid TEXT
);
--> statement-breakpoint
CREATE INDEX idx_tasks_task_operation_results_expires_at ON tasks_task_operation_results(expires_at);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tasks_task_operation_results_uid ON tasks_task_operation_results(uid);
