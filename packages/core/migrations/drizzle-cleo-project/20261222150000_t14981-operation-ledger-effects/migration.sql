ALTER TABLE tasks_task_operation_results ADD COLUMN ledger_applied_at TEXT CHECK ("ledger_applied_at" IS NULL OR "ledger_applied_at" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*');
--> statement-breakpoint
CREATE INDEX idx_tasks_task_operation_results_ledger_applied
  ON tasks_task_operation_results(ledger_applied_at);
