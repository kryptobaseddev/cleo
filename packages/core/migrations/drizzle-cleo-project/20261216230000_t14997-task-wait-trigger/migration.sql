-- T14997 — an external wait records its trigger.
--
-- Additive only. Two NULL-able columns on `tasks_tasks`:
--   waiting_for    the party or condition that ends the wait
--   waiting_until  when to look at the wait again (ISO-8601 UTC)
-- `cleo resume` shows them with `waiting_on`, so a wait lives in task state
-- instead of only in mail. No existing row changes: both columns are NULL
-- after the migration. They sync with the row, and the migration runner
-- regenerates the capture triggers for them.
--
-- @task T14997

ALTER TABLE `tasks_tasks` ADD COLUMN `waiting_for` TEXT;
--> statement-breakpoint
ALTER TABLE `tasks_tasks` ADD COLUMN `waiting_until` TEXT;
