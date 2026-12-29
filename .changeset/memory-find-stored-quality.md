---
id: memory-find-stored-quality
tasks: [T16285]
kind: fix
summary: "cleo memory find puts the memory of higher stored quality first among hits that match the words equally."
---

`cleo context pull` already ranked by stored quality; `cleo memory find` returned
equal word matches in the order they were saved. Both now take the weights, and
the 0.5 a memory without a score counts as, from `recall-ranking.ts`. In find,
quality only decides between equal word matches, so a better match stays first
whatever its score. Provenance still ranks above quality. When full-text search
is unavailable, quality decides before date, frequency or confidence.
Hits from the main brain keep their order: best match, then newest.
