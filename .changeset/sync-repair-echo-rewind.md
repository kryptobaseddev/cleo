---
id: sync-repair-echo-rewind
tasks: [T15089]
kind: fix
summary: "cloud sync no longer fails with NOT NULL constraint failed: tasks_audit_log.action when a repair transaction's own echo is rebased"
---

A journal-only transaction (the repair diff or a rebind reconcile) journals rows
as they already stand. When its own echo was rebased under later local writes,
the rewind undid its ops as if they were writes: it re-inserted each orphan
delete's row from an empty before-image (NOT NULL failed, so the whole pull
failed after the push) and deleted every row its inserts journaled, which the
echo could then void on references it inserts later in the same transaction.

- The rewind restores only row meta for a journal-only transaction (`via`
  `repair` or `rebind`); no row value moves. The `fk_orphans` repair, which
  really writes a sentinel row and re-parents children, is now an ordinary
  `write` frame and rewinds as one (older ones are told apart by their actor).
- An orphan delete carries the row's last journaled image as its before-image;
  an orphan this replica never journaled is forgotten locally (meta tombstone,
  ledger) and never sent, so no replica ever receives an empty before-image.
- An echoed journal-only transaction writes no column whose value the row
  already holds, so a write-once table's guard is not tripped.
- A foreign REPLACE seals as a U carrying every merge group it touches whole
  (missing members are NULL), and a rebind reconcile records whole groups. A
  journal-only U already on the stream that carries part of a group (sent
  before this fix) is completed from each receiver's own row, on the echo and
  on every peer, instead of being refused as malformed; any other partial
  group is still refused.
