---
id: t15688-task-note-holds
tasks: [T15688, T15717]
kind: fix
summary: "A STOP or HOLD in a task note stays on the lead board, briefing and resume until it is retired"
---

Every note of the lead's roots, of the open tasks below them and of the next action's tasks is
replayed at read time, so later notes or a checkpoint on another task no longer hide a hold.
Holds on all other tasks, closed or moved away, are counted in one line, and
`cleo session directive list` shows them. The verified lead's checkpoint retires holds on its own
root only, and its reply names each one first, with how to keep it or undo.
`cleo session directive retire <taskId>#<note>` retires a single note's hold.
