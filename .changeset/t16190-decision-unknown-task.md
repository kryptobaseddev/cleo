---
id: t16190-decision-unknown-task
tasks: [T16190]
kind: fix
summary: cleo memory decision-store refuses a linked task that does not exist instead of storing the decision without it
---

A call that names an unknown task used to store the decision; it is refused now, so a script that names a wrong task gets an error where it got exit 0. Decisions already stored are not touched. `cleo memory decision-store --linked-task` and the `memory.decision.store` operation refuse an unknown task with `E_NOT_FOUND` (exit 4), as `cleo memory store` does. The operation also refuses a `taskId` that is not a string, `null` included, with `E_INVALID_INPUT`; it used to be ignored. A malformed id was already refused on the command line (exit 6) and is now refused for callers of the core function too. Nothing is stored, and a decision that is already there stays as it was.

Before, the decision was stored without the link, and only `originLinks.notLinked` in the reply named the task. Name the right task, or leave `--linked-task` out.

A done, cancelled or archived task is still accepted. Imports, sync, restores and automatic writers are not affected: they store a decision even when its task is not known here.
