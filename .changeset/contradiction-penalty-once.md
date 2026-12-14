---
id: contradiction-penalty-once
tasks: [T13060]
kind: fix
summary: "consolidation penalises a contradicting memory pair once, records it with both ids and makes it reversible with cleo memory contradiction-rollback"
---

The consolidation contradiction detector lowered the weaker entry's quality by
0.15 on every run for the same pair.

- A pair's two `contradicts` edges now record that its penalty applied; a pair
  already recorded is reported but never penalised again.
- Each run that penalises anything writes a receipt under
  `.cleo/backups/brain-contradiction/` before its first write, naming both ids,
  the penalised entry and its quality before and after. Edges and quality
  change in one transaction.
- `cleo memory contradiction-rollback <receipt>` reverses the run: the pair's
  edges from the run are kept but marked reversed (provenance
  `consolidation:contradiction:reversed`, weight 0), so the pair is never
  penalised again, and the entry's quality comes back. It is
  idempotent.
- The consolidation result (and its `brain_consolidation_events` row) lists the
  pairs penalised this run and the receipt path.
