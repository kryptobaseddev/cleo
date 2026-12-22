ALTER TABLE tasks_task_operation_results ADD COLUMN owner_id TEXT;
--> statement-breakpoint
ALTER TABLE tasks_task_operation_results ADD COLUMN owner_heartbeat_at TEXT;
--> statement-breakpoint
CREATE INDEX idx_tasks_task_operation_results_owner_heartbeat ON tasks_task_operation_results(owner_heartbeat_at);
