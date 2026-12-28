---
id: t15348-stale-locked-worktrees
tasks: [T15348]
kind: fix
summary: A merged worktree locked for a task that never closed is reported and can be pruned
---

A worktree stayed `active` forever when its pull request merged but its task stayed pending. `cleo worktree list` and `cleo gc --report` now show it as stale-locked, with the pull request, the task and the age of the lock.

`cleo worktree prune --orphaned` offers it when git proves the merge and the disposal proof holds. It archives the checkout first and keeps the branch. A lock with a live holder, a lock someone set by hand and a claimed task are never touched. The daily background census only reports these worktrees.

`cleo doctor worktrees` names each task still pending after a pull request from its branch merged.
