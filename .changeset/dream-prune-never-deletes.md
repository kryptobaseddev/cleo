---
id: dream-prune-never-deletes
tasks: [T13062]
kind: fix
summary: "Dream pruning never hard-deletes: rows are invalidated with a receipt; cleo brain compact is the explicit purge"
---

No dream (`runConsolidation`) step issues DELETE on a brain table any more
(D11255: unattended runs make only reversible changes).

- Step 9f prune sweep (`runPruneSweep`) sets `invalid_at` on qualifying rows
  instead of deleting them and returns a receipt (ids per table plus the
  `invalid_at` written), stored with the run in `brain_consolidation_events`.
  Its result fields are now `invalidated`, `wouldInvalidate`, `cap` and
  `receipt`.
- Step 4b pattern dedup invalidates duplicates instead of deleting them.
- Step 9c homeostatic decay prunes an idle edge by dropping its weight to 0
  (the `prune` weight-history row keeps the prior weight); the row is kept.
- Step 9d history retention only counts rows past retention
  (`pruneStaleHistory` gains `dryRun`).
- New `cleo brain compact` purges the embeddings of invalidated memories and
  the plasticity/weight history past retention. Dry run by default; `--apply`
  writes a receipt under `.cleo/backups/brain-compact/` before deleting.
  Vector search already skips invalidated memories.
- `runPruneSweep` and `cleo brain maintenance` default to a dry run
  (`--apply-prune` to invalidate). The per-run cap is configurable with
  `brain.sweeper.maxPerRun` (default 500).
