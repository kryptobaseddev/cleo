---
id: t16914-memory-commands
tasks: [T16914]
kind: fix
summary: "cleo doctor --brain and cleo memory pending-verify show what the store holds. Errors that memory took for an empty result now stand in the log."
---

Five of the eight figures of `cleo doctor --brain` asked for columns that no store
has, and took the error for 0: duplicates, last consolidation, old entries never
found, test rows and the background loop. `cleo memory pending-verify` never showed
patterns for the same reason. All of them are repaired, and a store that refuses a
query is now reported as a failure with its error.

A memory function that goes on after an error of the store says so once in the log.
Old entries that no search ever returned are a warning and no longer a failure.
