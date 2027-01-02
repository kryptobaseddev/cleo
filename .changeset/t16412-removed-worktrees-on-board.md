---
id: t16412-removed-worktrees-on-board
tasks: [T16412]
kind: feat
summary: The lead board names the worktrees CLEO removed by itself
---

`cleo session board --lead` now shows `removedWorktrees`: how many worktrees CLEO removed without being asked, and the newest ones with task, path, branch, head commit, time and reason. The window is the last 24 hours, or since the last lead checkpoint when that is older. Every entry is in `.cleo/audit/worktree-auto-removed.jsonl`. Removals from before this version are not listed.

`CLEO_MERGE_SWEEP_CLEANUP=0` works as before, but its texts now say that it covers the merge sweep only. Closing a task still removes its worktree. `worktree.holdRemoval` stops every automatic removal.
