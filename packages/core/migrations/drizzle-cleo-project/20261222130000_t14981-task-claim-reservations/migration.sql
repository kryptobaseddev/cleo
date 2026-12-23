CREATE TABLE tasks_task_claim_reservations (
  task_id TEXT PRIMARY KEY REFERENCES tasks_tasks(id) ON DELETE CASCADE,
  reserved_for TEXT NOT NULL,
  until TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK ("created_at" IS NULL OR "created_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  uid TEXT
);
--> statement-breakpoint
CREATE INDEX idx_tasks_task_claim_reservations_until ON tasks_task_claim_reservations(until);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tasks_task_claim_reservations_uid ON tasks_task_claim_reservations(uid);
