---
id: t15958-key-trades
tasks: [T15958, T15944]
kind: fix
summary: Sync applies renumbered criteria and evidence bindings instead of stopping or dropping them
---

Rows of one transaction that trade a UNIQUE key (renumbered acceptance criteria, swapped slugs) apply, rewind and replay in full. An evidence binding received from a device takes its criterion's local id from the criterion's uid, and stays marked stale when the criterion text changed.
