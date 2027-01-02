---
id: t15958-keep-replica
tasks: [T15958]
kind: fix
summary: A sync that worked off its backlog keeps the store's replica id
---

When the undo log had passed its budget, the next pull that reached the head always gave the store a new replica id, even if that same pull had already drained the undo. It now keeps the id and clears the warning when the undo is below the warning level.
