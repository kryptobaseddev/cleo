---
id: budgeted-retrieval-stored-quality
tasks: [T16113]
kind: fix
summary: "Budgeted memory retrieval ranks text matches by their stored quality score instead of counting every one as 0.5."
---

Full-text and LIKE memory searches returned raw rows with column names such as
`quality_score`, while `retrieveWithBudget` read `qualityScore`. Searched rows are
now converted once, where they become typed, so between entries of equal recency
feedback that changes a score also changes the order. Recomputing a score also
marks the entry as recently updated, which can outweigh the change for seven
days (T16121). A missing or null score still counts as 0.5.
The rows `searchBrain` returns now carry the documented camelCase names, and
`verified` and `actionable` are booleans.
