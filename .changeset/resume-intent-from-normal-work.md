---
id: resume-intent-from-normal-work
tasks: [T14997]
kind: feat
summary: "cleo resume shows each in-flight task's latest intent from notes, commits, PR bodies, verdicts, asks, decisions and mbx; waits carry a trigger (--waiting-for, --waiting-until); session end and handoff docs are no longer required steps"
---

Continuity came from session-end notes and handoff docs that crashed or
forgetful agents never wrote (D11268).

- `cleo resume` gives every in-flight task an `intent` (`latest` plus the
  newest entry per source, each with its `source`, time and ref) read from
  task notes, the task branch's head commit, linked PR bodies, review
  verdicts, open owner questions, linked decisions and the caller's AgentMBX
  threads (`--no-mbx` skips the last).
- `cleo update --waiting-for "<party or condition>" --waiting-until <ISO>`
  store the trigger that ends a wait in two new task columns (forward-only
  migration; NULL for every existing row). `cleo resume` shows it as
  `wait` and marks it `due` once its time passed; `--waiting-on none`
  clears the trigger with the wait.
- Decisions linked to a task (`cleo ask answer`, `cleo memory
  decision-store --linked-task`), owner fences included, show on that task
  in `cleo resume` as `decisions` with their reasons.
- CLEO-INJECTION.md, ct-cleo, ct-task-executor and ct-orchestrator no longer
  tell agents to run `cleo session end` or write handoffs; it stays optional.
