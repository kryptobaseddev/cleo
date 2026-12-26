-- T14921 — a task records what it is waiting on.
--
-- Additive only. One NULL-able column on `tasks_tasks`:
--   waiting_on  owner | person | pr | lab | ci
-- A lane-owned task names its wait here instead of in its title, and
-- `cleo resume` groups the board by it. No existing row changes: the column is
-- NULL after the migration. It syncs with the row, and the migration runner
-- regenerates the capture triggers for it.
--
-- @task T14921

ALTER TABLE `tasks_tasks` ADD COLUMN `waiting_on` TEXT CHECK ("waiting_on" IN ('owner', 'person', 'pr', 'lab', 'ci'));
