---
id: dream-prune-never-deletes
tasks: [T13062]
kind: fix
summary: "Dream pruning never hard-deletes: rows are invalidated with a receipt; cleo brain compact is the explicit purge"
---

No dream (`runConsolidation`) step deletes memory any more (D11255: unattended
runs make only reversible changes); it deletes only from tables classified
`derived`, local caches rebuilt from synced rows.

- Step 9f prune sweep (`runPruneSweep`) sets `invalid_at` on qualifying rows
  instead of deleting them and returns a receipt (ids per table plus the
  `invalid_at` written), stored with the run in `brain_consolidation_events`.
  Its result fields are now `invalidated`, `wouldInvalidate`, `cap` and
  `receipt`.
- Step 4b pattern dedup invalidates duplicates instead of deleting them and
  returns a receipt of their ids.
- Step 9c homeostatic decay prunes an idle edge by dropping its weight to 0
  (the `prune` weight-history row keeps the prior weight); the row is kept.
- Step 9d history retention only counts rows past retention
  (`pruneStaleHistory` gains `dryRun`).
- New `cleo brain compact` is the one explicit purge (owner decision D11257):
  the embeddings of memories invalidated more than 90 days ago, and
  plasticity/weight history older than 90 days. `prune` weight-history rows
  (Step 9c receipts) are never purged. Dry run by default; `--apply` writes a
  receipt listing every purged id under `.cleo/backups/brain-compact/` before
  deleting. The T10348 row cap, which deleted recent history regardless of age,
  is removed.
- A dream deletes only from tables classified `derived` (local caches rebuilt
  from synced rows, such as the surprisal tree in `brain_memory_trees`).
- Edges at weight 0 are no longer live links. One rule, `liveEdgeSql()` in
  `@cleocode/core/memory/edge-types`, filters every reader that presents edges
  as links: graph traversal, neighbors, node context, impact (`getImpact`),
  graph views (`queryGraphNodes`, Studio `/api/v1/graph`, cross-substrate
  bridges, the `@cleocode/brain` adapter), code reasoning, living-brain and the
  task/code bridges; invalidated observations no longer enter Step 10 (dreamer
  upgrade) or surprisal priors. Vector search already skipped invalidated
  memories.
- `runPruneSweep` and `cleo brain maintenance` default to a dry run
  (`--apply-prune` to invalidate). The per-run cap is configurable with
  `brain.sweeper.maxPerRun` (default 500).
