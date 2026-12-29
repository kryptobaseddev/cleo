---
id: t16188-acceptance-text
tasks: [T16188]
kind: fix
summary: After a sync a task's acceptance text names every criterion the task has
---

Two devices that each added a child to the same parent ended with an acceptance text that named only one of them, and a later `cleo req add` on that parent deleted the other child's criterion everywhere. The text is now rebuilt from the criteria after each sync, and the `cleo req` commands start from the criteria instead of the text.
