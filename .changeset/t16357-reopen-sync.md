---
id: t16357-reopen-sync
tasks: [T16357]
kind: fix
summary: A reopened task stays open after a sync, and its new evidence is kept
---

A task reopened with `cleo update <id> --status pending` went back to done at
the next sync, and evidence recorded before it was completed again was lost.
The same happened to a done epic that got a new or moved child, or a repair by
`cleo doctor type-matrix`. Other devices refused these reopens because the
change did not say that it was one. Now it does, and every device takes it.

Until all devices of a project run this release, reopen a done task with
`cleo restore task <id>`, not with `cleo update --status pending`. Do that for a
done parent too, before you add or move a task under it.

A sync conflict now keeps the value that was not taken, so it can still be
chosen after a cloud restore. To bring back evidence lost this way, on one
device: `cleo restore task <id>`, then
`cleo cloud conflicts resolve <conflict> --keep theirs` for the newest evidence
conflict of the task, then complete it again, with every parent the restore
reopened.
