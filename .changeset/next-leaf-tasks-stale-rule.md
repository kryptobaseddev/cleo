---
id: next-leaf-tasks-stale-rule
tasks: [T14713]
kind: fix
summary: "cleo next suggests only ready leaf tasks (task or subtask), never an epic or saga, and a task created more than 90 days ago that unblocks nothing ranks below recent ready work in its band"
---

`cleo next` (and the briefing's next tasks, `cleo plan` and `cleo analyze`,
which share its candidate filter) could suggest a pending epic or saga. Only
ready leaf tasks are candidates now. Leaf means the task's type, not its
structure: a pending epic with no children is still never suggested.

Staleness rule: a ready task created more than 90 days ago with no open
dependents earns no anti-starvation age bonus and takes a -100 tiebreak
penalty, so within its priority band and severity it ranks below every recent
ready task. An old task that other open tasks depend on is never stale and
keeps its age and leverage bonuses. Band and severity still decide first.

The rule lives in the shared scorer, so it also reorders every other surface
that ranks through it: `cleo orchestrate ready` and the focus ready wave, the
wave listing, the session handoff's next tasks, and the orchestrator bootstrap
and startup suggestion.
