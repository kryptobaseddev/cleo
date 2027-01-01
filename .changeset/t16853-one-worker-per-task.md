---
id: t16853-one-worker-per-task
tasks: [T16853]
kind: fix
summary: "A task can no longer get a second running worker: a start is refused while an earlier worker still has the task."
---

A start of a task first looks at its earlier workers on this computer. A worker whose
process is gone is closed and its claim freed. One that still runs refuses the start. When
CLEO cannot prove either, it changes nothing and names the command that closes the record:
`cleo orchestrate worker-exit --instance <id>`. Worker records now hold the attempt number,
the claim generation and the start time of the process, so a reused process number is not
taken for the worker.
