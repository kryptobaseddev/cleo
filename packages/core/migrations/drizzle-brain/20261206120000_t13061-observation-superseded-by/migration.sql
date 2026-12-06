-- T13061: `superseded_by` on `brain_observations`, the supersede pointer.
--
-- Consolidation's dedup and cluster-summary steps used to retire rows by
-- setting `invalid_at` with no pointer (dedup) or by prefixing the narrative
-- with `[ARCHIVED]` (summary), which mutated the content. They now leave the
-- content unchanged and point the retired row at its survivor or summary,
-- with a rollback receipt (memory/observation-supersede.ts).
--
-- Additive only: one NULL-able column; no existing row changes. The column
-- syncs with the row; the migration runner regenerates the capture triggers.
--
-- @task T13061

ALTER TABLE brain_observations ADD COLUMN superseded_by TEXT;
