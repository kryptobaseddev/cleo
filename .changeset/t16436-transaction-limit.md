---
id: t16436-transaction-limit
tasks: [T16436]
kind: fix
summary: One repair of a large table no longer becomes one huge synced transaction
---

A repair, remint, rekey or rebind of more than 50,000 changes now seals as several transactions. A pull takes every part of a transaction that arrives in parts; it used to keep the first part only, so the transaction never applied. `cleo doctor sync-journal` names sealed, unsent transactions above the limit in `tooLarge`.
