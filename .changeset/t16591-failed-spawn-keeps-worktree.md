---
id: t16591-failed-spawn-keeps-worktree
tasks: [T16591]
kind: fix
summary: A failed or timed-out spawn no longer removes its worktree unannounced
---

A failed or timed-out spawn removed the worktree it had created even with `worktree.holdRemoval` on, and the removal was not listed for the lead. Now the hold keeps the worktree, and the error names its path and branch. Without the hold, the removal appears under `removedWorktrees` on the lead board like every other one.

A worktree with uncommitted or unpushed work always stays after a failed spawn. Before, its content was archived and the worktree removed.
