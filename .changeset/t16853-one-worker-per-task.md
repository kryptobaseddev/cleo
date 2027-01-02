---
id: t16853-one-worker-per-task
tasks: [T16853]
kind: fix
summary: "A task can no longer get a second running worker: a start is refused while an earlier worker still has the task."
---

A start of a task first looks at its earlier workers on this computer. A worker whose
process is gone is closed and its claim freed. One that still runs refuses the start. When
CLEO cannot prove either, it changes nothing and names the command that closes the record:
`cleo orchestrate worker-exit --instance <id>`. A worker in another container or on another
computer is never taken for gone. Worker records now hold the attempt number, the claim
generation, the start time of the process and the place where its number is valid. A
playbook's next agent step waits for the running worker of its task.
