ALTER TABLE tasks_task_operation_results ADD COLUMN grant_jti TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tasks_task_operation_results_grant_jti ON tasks_task_operation_results(grant_jti);
