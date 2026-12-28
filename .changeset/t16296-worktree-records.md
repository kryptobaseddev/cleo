---
id: t16296-worktree-records
tasks: [T16296, T16290]
kind: feat
summary: CLEO records who made every worktree and branch, and cleo worktree list --unexplained shows the ones nobody accounts for.
---

A plain git worktree add now leaves a row in the worktree log through the managed post-checkout hook: path, branch, task, session, agent, harness conversation and time. What the hook missed is recorded the first time CLEO lists the worktrees. cleo worktree list no longer labels an unknown worktree cleo-spawn: it shows manual, who made it, and what is unknown. The lead board flags such worktrees. Run cleo upgrade to refresh the installed hook.
