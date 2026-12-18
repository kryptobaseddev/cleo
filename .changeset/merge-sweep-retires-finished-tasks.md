---
id: merge-sweep-retires-finished-tasks
tasks: [T15063]
kind: feat
summary: "the merge sweep retires each finished task once, with a merge_lifecycle receipt, and its dry run plans the worker stop, session end and worktree disposal"
---

When the merge sweep finishes a task (a `Closes:` PR, or a merged PR whose task
was already completed another way, such as by hand after a `Refs:` PR), it
stops the task's own worker, ends the task's worker sessions and disposes its
worktree through `disposeWorktree`, in that order.

- Each task gets one `merge_lifecycle` audit row per PR (`cleo log --task T####`)
  naming the process groups signalled, the sessions ended and the worktree
  removed or kept with its reason. A stored receipt is never redone, so a task
  completed by hand after its `Refs:` PR is retired once, on the next sweep or
  `cleo done --from-merge <pr>`.
- `cleo done --from-merge <pr> --dry-run` now lists the same plan under
  `hooks.lifecycle`: the worker groups every ownership check proves, the
  sessions that would end and the worktree cleanup's dry run. Nothing is
  signalled, ended or removed.
- A worker process is signalled only when its start time matches the worker
  record or lease of that task, and never when it belongs to another task, the
  caller or an ancestor.
