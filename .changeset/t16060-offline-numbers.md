---
id: t16060-offline-numbers
tasks: [T16060]
kind: fix
summary: Two devices that give the same number to different tasks while offline keep both tasks
---

One task keeps the number and the other takes the next free one, with its criteria, evidence and relations, on every device. Two criteria that take the same place on a task, written or for a child task, both stay too: one keeps the place and the other moves to the end of the list. This holds for any number of devices, for decisions and sticky notes too, and a store where an earlier release held such a task recovers on its next sync. `cleo cloud sync`, the briefing and `cleo show` name the old and the new number.
