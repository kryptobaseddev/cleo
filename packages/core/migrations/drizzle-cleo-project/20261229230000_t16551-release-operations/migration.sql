-- T16551 — a release record holds what a project needs to run and undo the release.
--
-- Additive only. One NULL-able column on `tasks_releases`:
--   operations_json  live version, targets, build file, approval, smoke result, restart,
--                    rollback, data checks, follow-ups and the project's own fields, as JSON
-- No existing row changes. It syncs with the row, and the migration runner
-- regenerates the capture triggers for it.
--
-- @task T16551

ALTER TABLE `tasks_releases` ADD COLUMN `operations_json` text;
