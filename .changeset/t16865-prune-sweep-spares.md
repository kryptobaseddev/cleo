---
id: t16865-prune-sweep-spares
tasks: [T16865]
kind: fix
summary: "The prune sweep of memory consolidation never ends a decision or a memory the owner verified."
---

Its rule looked at the quality, the citations and the age of a row only. It now
leaves the decisions table out and skips verified rows; a dry run counts the
same rows.
