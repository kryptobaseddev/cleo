---
id: t15823-harness-workers
tasks: [T15823]
kind: fix
summary: orchestrate status lists workers that a harness started
---

`cleo orchestrate status` listed only workers with a stored record, so a worker started by a harness did not appear. It now also lists each live session bound to a linked worktree whose branch names a task, with that task, the session, its parent session when known and the worktree. Nothing is stored for it and the session's focus is not changed. `cleo worktree list` labels a worktree under `.claude/worktrees/` as `claude-agent` even when it was not adopted.
