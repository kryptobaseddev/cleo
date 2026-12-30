---
id: t16617-plan-view
tasks: [T16617]
kind: feat
summary: An edit of the plan during a goal is named by cleo goal status, show, focus and briefing, with the new version and next step
---

When the plan document of a running goal is edited, `cleo goal status`, `cleo show`,
`cleo focus` and `cleo briefing` now carry `planChange`: the plan, the version the run
started with, the version now, the step to go on with, and the command that opens it.
Briefing no longer recommends the step recorded before the edit. The goal, its criteria
and its proofs are not touched.
