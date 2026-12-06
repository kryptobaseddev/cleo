---
id: next-leaf-tasks-stale-rule
tasks: [T14713]
kind: fix
summary: "cleo next suggests only ready leaf tasks (task or subtask), never an epic or saga, and a task created more than 90 days ago ranks below recent ready work in its band"
---

`cleo next` (and the briefing's next tasks, `cleo plan` and `cleo analyze`,
which share its ranking) could suggest a pending epic or saga. Only ready
leaf tasks are candidates now.

Staleness rule: a ready task created more than 90 days ago earns no
anti-starvation age bonus and takes a -100 tiebreak penalty, so within its
priority band and severity it ranks below every recent ready task. Band and
severity still decide first.
