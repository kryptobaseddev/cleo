---
id: t15964-goal-status
tasks: [T15964]
kind: fix
summary: "Show drafts from the active goal store in cleo goal status and its task filter."
---

`cleo goal status --task` finds the primary task, additional tasks and criterion references in `.cleo/goals` or the configured store. Legacy goals remain visible. When two drafts share a name, status shows the same one that `cleo goal start` would launch.
