---
id: t16617-plan-view
tasks: [T16617]
kind: feat
summary: cleo plan shows, finds, saves and shares the plans of a project; an edit of the plan during a goal is named wherever the goal is read; the priority list moves to cleo next --all
---

- `cleo plan` lists the open plans with state, progress, people, next step, goal and
  what each waits for. `cleo plan <task, slug or words>` opens the one that matches,
  lists several, and exits with 4 when there is none.
- `cleo plan save` reads Markdown from stdin and keeps the document, its task and the
  links in one step. The answer has the line that reopens it. A second save changes the
  same plan, adds new steps as criteria and removes none. Another text over an existing
  plan needs `--base <version>`, so nobody overwrites what they have not read. `--owner`
  asks the owner before anybody starts.
- `cleo plan join|leave|handoff|done <plan>` lets several agents share a plan. A step
  that somebody holds is refused with the name of the holder. Each act is a note on the
  plan's task and, when AgentMBX runs, a message to the others on the plan.
- When the plan of a running goal is edited, `cleo goal status`, `cleo show`,
  `cleo focus` and `cleo briefing` carry `planChange`: the version the run started with,
  the version now and the step to go on with. The goal and its proofs are not touched.
- **Changed:** the task priority list that `cleo plan` used to print is `cleo next --all`.
