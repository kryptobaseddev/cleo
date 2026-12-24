---
id: goal-stop-deadline
tasks: [T15665]
kind: fix
summary: "Report interrupted goal ticks and share one deadline across runtime loading and CLEO reads."
---

Stop reports `E_GOAL_TICK_TIMEOUT` when the deadline expires and
`E_GOAL_TICK_INTERRUPTED` when a signal ends the child first. The recorded
run and turn in `cleo goal status` tell a returning lead where to resume.
When available, the hook shows the last known turn, proof count and active
stage without replaying a tick. A failed import reports its own error, and
a completed tick keeps its answer even if it crossed the deadline.
Incomplete status replies report their byte count without quoting goal content.
