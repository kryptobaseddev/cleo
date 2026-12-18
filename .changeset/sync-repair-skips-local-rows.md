---
id: sync-repair-skips-local-rows
tasks: [T15056]
kind: fix
summary: "cleo doctor sync-journal --repair no longer counts rows kept local by their identity spec as rows without uid"
---

A `tasks_release_changes` row with no task (and any other row its identity
spec keeps local through `localWhenNull` or `localUnlessFirst`) has no uid by
design and is never captured. The repair diff still read it, found no uid and
no natural uid, and kept the table suspect with "row(s) without uid: run the
identity fill first", which no fill can satisfy. The genesis cut, and so
`cleo sync enable push`, stayed refused. The live cleocode store hit this with
six NULL-task release changes copied by the bare-strand reconcile.

The repair now diffs only the rows that sync, the same set the capture
triggers journal.
