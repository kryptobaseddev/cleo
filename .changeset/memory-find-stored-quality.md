---
id: memory-find-stored-quality
tasks: [T16285]
kind: fix
summary: "cleo memory find orders hits that match the words equally by stored quality, as cleo context pull does."
---

`cleo memory find` returned equal word matches in the order they were saved. It
now weighs them with the rule of `cleo context pull`, taken from the same place:
stored quality (0.5 without a score), and a bonus worth 0.2 of quality for a
memory updated in the last seven days. Date of creation and source decide between
equal matches only when that rule ties. A better word match still comes first
whatever the quality. `context pull` itself is unchanged: it counts every text
match alike and puts patterns first. Hits from the main brain keep their order:
best match, then newest.
