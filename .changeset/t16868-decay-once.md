---
id: t16868-decay-once
tasks: [T16868]
kind: fix
summary: "Link weights lose weight once for each idle day, however often a consolidation runs."
---

Step 9c of memory consolidation lowered a link for all its idle days each time
it ran, so two passes on one day lowered it twice. It now keeps a mark of the
time up to which it has counted. Several passes lower a weight as far as one
would, and a stopped pass goes on at the link where it stopped.
Step 6b, which strengthens links of the code graph, counts each retrieval once.
