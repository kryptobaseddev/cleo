---
id: goal-stop-deadline
tasks: [T15665]
kind: fix
summary: "Report interrupted goal ticks and share one deadline across runtime loading and CLEO reads."
---

Stop reports `E_GOAL_TICK_TIMEOUT` when the deadline expires and
`E_GOAL_TICK_INTERRUPTED` when a signal ends the child first. The recorded
run and turn in `cleo goal status` tell a returning lead where to resume.
Incomplete status replies report their byte count without quoting goal content.
