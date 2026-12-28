---
id: t16117-memory-snapshot-digest
tasks: [T16117]
kind: chore
summary: "memory tables are counted and digested from one read-only snapshot"
---

Internal groundwork for the AKB memory export: every memory table is counted and
digested inside one read-only snapshot, and the rows file gets its final name only
once it is safely written. No command uses it yet.
