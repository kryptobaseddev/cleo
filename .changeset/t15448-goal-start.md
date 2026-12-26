---
id: t15448-goal-start
tasks: [T15448]
kind: feat
summary: "cleo goal start <slug> reviews a goal and starts it through CLEO Goal, for the owner, an orchestrator or a lead"
---

`cleo goal start <slug>` validates the goal, prints the launch review and starts
it through `cleo-goal start --json`. The owner, an orchestrator session or a lead
session can start one with no human step, on every OS. A worker is refused and
told how to request one. Each start is recorded in `.cleo/audit/goal-start.jsonl`
with its session, on whose behalf it ran, the delegation used and the run id;
refusals are recorded there too. The goal is tied to the harness session
(`--session <id>` names another, and is required where the harness exports no
session id), and who started it is passed on to CLEO Goal.
