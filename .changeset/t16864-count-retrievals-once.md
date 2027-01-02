---
id: t16864-count-retrievals-once
tasks: [T16864]
kind: fix
summary: "Learning link weights counts each retrieval once, in the order of time, so weights no longer rise with every pass."
---

Steps 6 and 9b of memory consolidation counted the same 30 days again on every
pass. Each now keeps a mark of the last retrieval it counted, written in the
same transaction as the changes, so a stopped pass goes on where it stopped.

Step 9b also went session by session instead of by time. Sessions that
overlapped gave pairs with a negative gap and a change without bound. It now
uses one sequence in time. `edgesCreated` counts links that were added.
