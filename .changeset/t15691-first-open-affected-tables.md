---
id: t15691-first-open-affected-tables
tasks: [T15691]
kind: fix
summary: "The first store open after an upgrade re-hashes only the tables the upgrade changes, instead of every synced row once per migration."
---

The first open of a large store after an upgrade no longer takes minutes. With change capture on, each pending migration re-hashed every synced row in the store: about 500,000 rows for each of nine migrations, 196 s on a 3.08 GB store. A migration now hashes and repairs only the tables it can change. The pre-migration snapshot and the sealing of pending changes are unchanged. The release smoke fails when that first open takes more than 60 s, and its receipt records the load average of each step.
