---
id: observation-supersede-chains
tasks: [T13061]
kind: fix
summary: "consolidation dedup and summaries supersede observations with a rollback receipt instead of invalidating them without a pointer or prefixing [ARCHIVED]"
---

Consolidation retired observations in two lossy ways: the dedup step set
`invalid_at` on exact `content_hash` duplicates with no pointer to the copy it
kept, and the summary step prefixed the originals' narratives with
`[ARCHIVED]`, changing their content.

- `brain_observations` gains `superseded_by` (a forward `drizzle-brain`
  migration). Duplicates and summarised originals keep their content, gain
  `superseded_by` (the survivor or summary) and `invalid_at`, and their
  citations move to the survivor exactly once: a repeated run moves nothing.
- Recall leaves superseded rows out as before (`invalid_at`); asking for
  history (`includeHistory`) returns them.
- Each run writes a receipt under `.cleo/backups/brain-supersede/` before its
  first write. `cleo memory supersede-rollback <receipt>` restores the pre-run
  rows and deletes the summaries the run created. It is idempotent and never
  undoes a later invalidation.
- Summary ids no longer collide when one run makes several summaries in the
  same millisecond.
