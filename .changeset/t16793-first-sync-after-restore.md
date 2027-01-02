---
id: t16793-first-sync-after-restore
tasks: [T16793]
kind: fix
summary: The first sync after a project was moved or put back is no longer refused
---

After a project store was moved to another disk, or an older backup was put back, the first `cleo cloud sync` was refused with "this store is bound to replica ..." and only the second one worked. The first one sends and receives now.
