---
id: t16778-goal-start-waits
tasks: [T16778]
kind: fix
summary: cleo goal start no longer hangs on a goal engine that answered and does not exit
---

`cleo goal start` waited until the goal engine had exited, without any limit. An
engine that hung after its answer held the command forever. It now takes the
answer and ends such an engine after two seconds.

A start may still take as long as the rehearsal of the goal needs. Every ten
seconds it says what it waits for, and Ctrl-C ends the engine and what it runs.
