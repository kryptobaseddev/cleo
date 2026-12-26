---
id: writer-lease-prune-released-rows
tasks: [T15075]
kind: perf
summary: "Store commands no longer scan every released writer-lease row when they claim a lease"
---

Every writer-lease claim inserted a new `_writer_leases` row and release only
marked it inactive, so the table grew by one row per claim (154k rows on the
cleocode store) and each claim's `MAX(epoch)` lookup scanned all of them.
A claim now deletes its lane's released rows in the same transaction, after
inserting the new active row that carries the highest epoch, so the epoch fence
stays monotonic and each lane keeps one row. The first claim on an existing
store prunes the backlog once.
