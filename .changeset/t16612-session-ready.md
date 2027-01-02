---
id: t16612-session-ready
tasks: [T16612]
kind: feat
summary: See before a session ends whether a fresh one could go on
---

`cleo session ready` lists what CLEO holds for the next session and what it does not: next action, saved state, rules, goals, handoff document, decisions, backup and a note for each of your tasks. It names what would be lost, such as uncommitted or unpushed work, with the command that stores it, and points at scratch files and mail you must judge yourself. It also shows what `cleo resume` would print, cut the same way, with the gaps. It writes no record and gives no leave to end a session.
