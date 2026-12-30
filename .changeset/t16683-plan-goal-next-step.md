---
id: t16683-plan-goal-next-step
tasks: [T16683]
kind: feat
summary: A plan comes with its running goal and the one next step in cleo briefing, focus and plan
---

- `plans.current` names what goes on with the first plan: `goal`, with its state and the command that goes on with it; and `next`, the step of the last `cleo save` or the first open criterion, with its source. `cleo plan` shows the open plan documents too.
- On this computer the goal can be one of another project, when the plan names both. An answer to a caller over a host never names another project.
- A plan whose task has a goal that can go on stands first.
- `cleo goal resume` and `cleo goal status --task` take a task id in either case; resume finds the goal that serves the task. `cleo goal status --task` with an id this project does not have says so, and names the projects of this computer with a goal for it.
