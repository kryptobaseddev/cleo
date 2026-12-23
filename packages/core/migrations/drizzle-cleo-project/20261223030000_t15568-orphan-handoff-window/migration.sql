-- T15568. Keep a bounded suffix of each matching handoff in board order.
-- Empty claim checks can then avoid loading historical coverage reports.
-- The original handoff remains authoritative and is never rewritten.
-- GLOB preserves default LIKE's ASCII case folding even on connections
-- where setting case_sensitive_like makes LIKE illegal in an index.
CREATE INDEX IF NOT EXISTS `idx_tasks_sessions_orphan_window`
  ON `tasks_sessions` (`status`, `ended_at`, `id`, substr(cast(`handoff_json` as blob), -512))
  WHERE `handoff_json` GLOB '*"[oO][rR][pP][hH][aA][nN]":{*';
