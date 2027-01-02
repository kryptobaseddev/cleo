---
id: t16300-akb-current-read
tasks: [T16300]
kind: chore
summary: "The AKB memory pilot has one checked way to read an export, and it answers only while the export is current"
---

Off by default, and no command reaches it. `openCurrentMemoryExport` checks the project,
the store, the origin of the file, the caller and the digest of the memories before and
after every read, and otherwise gives a refusal that names nothing. The past is given only
when it is asked for, to a caller who may read it.
