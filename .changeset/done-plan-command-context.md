---
id: done-plan-command-context
tasks: [T15244]
kind: fix
summary: "Bind generated evidence commands to the task's CLEO store and selected execution root, including external git worktrees and paths requiring shell quoting"
---

`cleo done --plan` and its recovery paths now share one task command context.
Printed CLEO commands pin `CLEO_PROJECT_ROOT` and `CLEO_EVIDENCE_GIT_ROOT`, tool
commands retain the execution-root working directory, and typed-gate processes
receive the same roots as structured options. This covers plan blockers and gate
writes, done-record failures, typed-gate checkout/reverify/rebind remedies, and
merge-close fallbacks.
