---
id: t16557-akb-failure-switch-rollback
tasks: [T16557]
kind: test
summary: "The AKB memory pilot is tested for failure, provider switch and rollback in both stores, and counts why it gave no answer"
---

The pilot stays off by default, and no command reaches it. The tests of a killed export, its
retry, a copy without its log, recovery and the provider switch now run for the global store
as for the project store. The switch goes the whole way back: with `sqlite` new memories are
written through the product, the old file is refused, SQLite answers with every write, and a
new export carries them. A host may give `openCurrentMemoryExport` an object in which it counts
each refusal by its reason. What the caller is told stays the same. `exportMemoryToAkb` takes
such an object too, and counts in it every export that put no file in place.
