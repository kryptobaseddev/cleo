---
id: t16296-worktree-records
tasks: [T16296, T16290]
kind: feat
summary: CLEO records who made every worktree and branch, and cleo worktree list --unexplained shows the ones nobody accounts for.
---

A plain git worktree add now leaves a row in the worktree log through the managed post-checkout hook: path, branch, task, session, agent, harness conversation and time. What the hook missed is recorded the first time CLEO lists the worktrees. cleo worktree list no longer labels an unknown worktree cleo-spawn: it shows manual, who made it, and what is unknown. cleo worktree list --unexplained lists them for a lead. Run cleo upgrade to refresh the installed hook.

New setting worktree.holdRemoval: while it is true, no automatic cleanup removes a worktree or a branch. That covers the daily census, the cleanup after a merge, completing or cancelling a task, scheduled cleanup and the daemon. They still preview what they would remove, and cleo briefing says that the hold is on. Only cleo worktree destroy removes one. Set it for one project with cleo config set worktree.holdRemoval true --type boolean, or for every project with --scope global. Older versions ignore it.
