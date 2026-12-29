---
id: t16190-decision-unknown-task
tasks: [T16190]
kind: fix
summary: cleo memory decision-store refuses a linked task that does not exist instead of storing the decision without it
---

- `cleo memory decision-store --linked-task` and the `memory decision.store` operation refuse an unknown task with `E_NOT_FOUND` (exit 4), and the operation refuses a `taskId` that is not a string with `E_INVALID_INPUT`. Nothing is stored. Before, the decision was stored without the link and only `originLinks.notLinked` in the reply named the task.
