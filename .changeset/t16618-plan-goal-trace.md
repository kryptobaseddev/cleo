---
id: t16618-plan-goal-trace
tasks: [T16618]
kind: feat
summary: A plan becomes a goal with cleo plan start, and cleo trace shows what belongs together
---

`cleo plan start <task or plan>` drafts the goal of a plan from the acceptance criteria of the task that owns it. The goal keeps the plan and its version in `meta.plan`. A second call shows the goal that is there. It never starts the run: `cleo goal start` does.

`cleo goal status --task` names the plans of the task and how to make a goal from one that has none. An edit of the plan is found by the version the goal was made from, also for a draft. `cleo goal resume` brings the plan, the finished steps and the next one.

`cleo trace <id>` shows for a task, a criterion, a goal, a criterion of a goal or a plan which tasks, criteria, goals and plans belong to it, both ways and across a split or combine. A task number that a plan only mentions is no link.
