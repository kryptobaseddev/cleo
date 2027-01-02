---
id: t16850-lost-claim-cannot-finish
tasks: [T16850, T16852]
kind: fix
summary: A worker that lost its claim can no longer finish or move the task, and a task that waits cannot be claimed or started
---

While another session holds a live claim, `cleo complete`, `cleo cancel`, `cleo delete` and a status change are refused. The answer names the holder and the next step. A cascade is refused as a whole when another session holds one of the tasks below. A claim that somebody takes while a completion or a status change runs stops that command, also when nobody held the task before. Notes and evidence stay open to everybody. The session above the holder, a lead and the owner go through; so do the merge sweep and the automatic close of a parent. An expired claim stops nobody. As the owner, use a session started with `cleo session start --owner` in your own terminal.

`cleo claim` and `cleo start` refuse a task with open dependencies or status blocked, and name what it waits for. A holder keeps and renews its claim while its task waits, and `--take-over` still takes the claim of a holder that is gone.
