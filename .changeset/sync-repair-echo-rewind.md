---
id: sync-repair-echo-rewind
tasks: [T15089]
kind: fix
summary: "cloud sync no longer fails with NOT NULL constraint failed: tasks_audit_log.action when a repair transaction's own echo is rebased"
---

A `repair` transaction (the repair diff or a rebind reconcile) journals rows as
they already stand. When its own echo was rebased under later local writes, the
rewind undid its ops as if they were writes: it re-inserted each orphan
delete's row from an empty before-image (NOT NULL failed, so the whole pull
failed after the push) and deleted every row its inserts journaled, which the
echo could then void on references it inserts later in the same transaction.

- The rewind restores only row meta for a repair transaction; no row value moves.
- An echoed repair writes no column whose value the row already holds, so a
  write-once table's guard is not tripped.
- A rebind reconcile records every merge group its touched columns belong to,
  and an own echo that carries part of a group (sent before this fix) takes the
  missing members from its own row instead of being refused as malformed.
