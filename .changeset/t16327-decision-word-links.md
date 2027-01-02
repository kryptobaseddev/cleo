---
id: t16327-decision-word-links
tasks: [T16327]
kind: fix
summary: A stored decision is no longer linked to ordinary capitalised words as if they were code symbols
---

Storing a decision made a graph node and a link for every capitalised word of four or more letters, so "Compare the project index" was linked to `symbol:Compare`. A single capitalised word is now linked only when the project's code index names such a symbol. Names with an inner capital (`BrainStore`, `storeDecision`) or two underscores are linked as before, and so are words all in capitals (`JSON`).

A decision stored before the project had a code index is not linked again later to single words that stand only in its rationale.

Old links are kept: nothing removes them automatically. Ten synthetic decisions in plain English had left 30 such nodes and 30 links. The code-link views already hide them once the project has a code index; `cleo memory graph-show`, `graph-neighbors` and `graph-stats` still show them. A repair with a preview, only with a current code index, is its own task (T16328).
