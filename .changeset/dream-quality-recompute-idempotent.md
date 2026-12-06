---
id: dream-quality-recompute-idempotent
tasks: [T13059]
kind: fix
summary: "memory quality scores derive from stored inputs: dream Step 2 and outcome correlation agree, keep contradiction penalties, and a second run writes nothing"
---

Dream Step 2 (`recomputeQualityScores`) added a citation boost to the stored
`quality_score` on every run, and outcome correlation (`correlateOutcomes`,
Step 9a.5 and task completion) added +/-0.05 per used entry on every run, so
scores ratcheted and every cited row was rewritten each cycle, flooding the
sync journal.

Both now run one pass, `recomputeDerivedQualities` (memory/quality-recompute, writing through store/memory-accessor),
over every live observation, learning, decision and pattern with a citation or
used-in-task feedback. Its score (`computeRecomputedQuality`) is a pure
function of stored inputs: the insert-time content score (content,
`source_confidence`, `memory_tier`), +0.01 per citation (cap +0.15), -0.01 per
full 30 days for unverified entries (cap -0.10), +/-0.05 from
`brain_usage_log` success/failure use, and -0.15 per recorded, non-reversed
contradiction penalty. A row is written only when its score changes.

Contradiction penalties now mark the edge leaving the penalised entry with
provenance `consolidation:contradiction:penalised`, so the recompute keeps the
penalty and a rollback (which marks both edges reversed) drops it.
`correlateOutcomes` flags a prune candidate only once.
