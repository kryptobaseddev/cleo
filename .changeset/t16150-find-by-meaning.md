---
id: t16150-find-by-meaning
tasks: [T16150]
kind: fix
summary: "`cleo memory find`, `memory search-hybrid`, `memory reason-similar` and `context pull` search the stored vectors when the words find nothing or only a weak match, and say whether they did. Session context says that it holds whole matches only. A write (`cleo add`, a new memory) no longer loads the embedding model in a one-shot process; its duplicate check records why it compared without it."
---
