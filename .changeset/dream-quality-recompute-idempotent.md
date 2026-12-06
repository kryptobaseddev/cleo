---
id: dream-quality-recompute-idempotent
tasks: [T13059]
kind: fix
summary: "dream Step 2 quality recompute is idempotent: scores derive from stored inputs and unchanged rows are never written"
---

Step 2 of the dream cycle (`recomputeQualityScores`) added a citation boost to
the stored `quality_score` on every run, so cited entries ratcheted toward 1.0,
and it touched `updated_at` on every cited row, which flooded the sync journal.

The score of a cited observation or learning is now a pure function of its
stored inputs (`computeRecomputedQuality` in `quality-scoring.ts`): the
insert-time content score, +0.01 per citation (capped at +0.15), and for
unverified entries -0.01 per full 30 days of age (capped at -0.10). A row is
written only when its derived score differs from the stored one, so a second
run writes nothing. Uncited entries keep their insert-time score.
