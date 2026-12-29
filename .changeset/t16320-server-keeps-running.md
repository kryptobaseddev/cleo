---
id: t16320-server-keeps-running
tasks: [T16320]
kind: fix
summary: A supervised server keeps running when its session claims another task or its claim lease expires, and a stop names what happened
---

`cleo run --class server` stopped a healthy server as `dispatch-ended` as soon as the starting session no longer held a live claim on the task, also when the session had only moved on to another task or the 30 minute lease had expired. The server now runs until its session ends, its task is done or cancelled, or another session claims the task, and the recorded reason says which: `session-ended`, `task-closed` or `task-taken-over`.
