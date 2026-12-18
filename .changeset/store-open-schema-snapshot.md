---
id: store-open-schema-snapshot
tasks: [T15076]
kind: perf
summary: "Store open answers its schema questions from one sqlite_master read instead of about 5000 probes"
---

The store open pass asked whether each table, index and trigger exists and
what columns each table has one statement at a time: about 5300 schema probe
statements per command on a large store (row identity, sync capture, owned
triggers, twin collapse, migration lineage). The pass now runs inside
`withSchemaSnapshot` (in `packages/core/src/store/sqlite-native.ts`, a module
every open already loads, so no module joins a command's startup graph), which reads
`sqlite_master` and every table's column list once and answers from memory.
DDL run on the same connection during the pass refreshes the snapshot, so an
answer is never stale; the leased pass takes its snapshot inside the lease.
`touchSet` reads every table's foreign keys in one statement instead of one
PRAGMA per table. A command now issues about 74 schema probe statements
instead of 5306, and the schema probe SQL drops from about 50 ms to 19 ms.
