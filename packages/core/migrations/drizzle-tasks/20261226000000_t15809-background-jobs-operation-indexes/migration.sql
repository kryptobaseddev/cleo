-- T15809: index the latest background_jobs attempt lookup used by briefing
-- and doctor (overall and status-filtered, newest started_at first).
--
-- Additive only: two composite indexes on the active `background_jobs` table.
-- Eliminates full-table scans and temp B-tree sorts on `readMaintainHealth`
-- (`WHERE operation = ? [AND status = ?] ORDER BY started_at DESC LIMIT 1`).
--
-- @task T15809

CREATE INDEX IF NOT EXISTS `idx_background_jobs_operation_started_at`
  ON `background_jobs` (`operation`, `started_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_background_jobs_operation_status_started_at`
  ON `background_jobs` (`operation`, `status`, `started_at`);
