---
id: t15928-safe-consolidation
tasks: [T15928, T15929]
kind: fix
summary: "Memory consolidation no longer hides verified or distinct memories, evicts at most 50 rows a step with a preview and an undo, and stops when its time is used."
---

Both evicting steps now leave decisions and verified memories alone, change at
most 50 rows a pass and write a receipt first. `cleo memory consolidate
--preview` lists the rows, and `cleo memory supersede-rollback <receipt>` takes
a run back. Old observations are folded only when they say the same and belong to the same
peer; they are
no longer replaced by a list of their titles.

The learning step looked every pair of memories up in the whole event table. It
now reads the recent events once: a pass over the cleocode store takes 40 s
instead of more than 9 minutes. It and the decay step stop inside themselves
when the time budget is used, and run only on request, never in a pass nobody
started. A store that a maintenance pass cannot finish no longer goes first
every time.
