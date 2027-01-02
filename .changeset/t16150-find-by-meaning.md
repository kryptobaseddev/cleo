---
id: t16150-find-by-meaning
tasks: [T16150]
kind: fix
summary: "`cleo memory find`, `memory search-hybrid` and `context pull` search the stored vectors when the words find nothing or only a weak match, `memory reason-similar` always; each says in meaningSearch whether it did, in a long-running host too. Session context says that it holds whole matches only. `cleo add` and a new memory no longer load the embedding model in a one-shot process. A duplicate warning or refusal, and a merged or pending memory, says how it was compared and why without vectors; a check with nothing to report prints nothing."
---
