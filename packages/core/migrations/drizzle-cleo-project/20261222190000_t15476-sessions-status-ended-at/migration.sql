-- T15476 — page ended sessions newest-first from an index.
--
-- Additive only: one index on `tasks_sessions`. `ended_at` is stored after
-- `handoff_json`, so ordering by it walked every row's overflow pages: 130 ms per
-- read on a store with 1,477 ended sessions, twice per `cleo briefing`. The
-- trailing `id` matches the reader's tie-break, so no sort remains.
--
-- @task T15476

CREATE INDEX IF NOT EXISTS `idx_tasks_sessions_status_ended_at` ON `tasks_sessions` (`status`,`ended_at`,`id`);
