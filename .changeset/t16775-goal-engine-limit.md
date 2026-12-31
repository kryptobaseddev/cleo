---
id: t16775-goal-engine-limit
tasks: [T16775]
kind: fix
summary: cleo goal resume no longer waits forever for a goal engine that does not exit
---

`cleo goal resume` waited without end when the goal engine did not exit. The time
limit was there, but it only asked the engine to stop and then waited on until it
did. The engine calls with a time limit now end the engine when the time is up.

A take-over that the engine has answered counts as done, even when the engine
hangs afterwards. Without an answer the error names the goal and the command
that shows its state.
