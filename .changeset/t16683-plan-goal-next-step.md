---
id: t16683-plan-goal-next-step
tasks: [T16683]
kind: feat
summary: A plan comes with its running goal and the one next step in cleo briefing, focus and plan
---

- `plans.current` names what goes on with the first plan: `goal`, with state, progress and the command that continues it, also when the plan names a goal of another project; and `next`, the step of the last `cleo save` or the first open criterion, with its source. `cleo plan` shows the open plan documents too.
- A plan whose task has an open goal stands first.
- A plan line says "waits for the owner" only for a question about this plan, with its words. Another question of the same task is named as that.
- `cleo goal resume` and `cleo goal status --task` take a task id in either case; resume finds the goal that serves the task.
