---
id: t15505-sweep-retired-worktree
tasks: [T15505]
kind: fix
summary: A merge sweep started from a worktree no longer recreates that worktree after it is disposed
---

A sweep started from a worker shell now runs and records its state in the main checkout. Before, a detached sweep could outlive its worktree and leave a stray `.cleo/cleo.db` and `merge-sweep.json` at the disposed path, and the next provisioning there failed with `E_WORKTREE_INVALID`. A sweep aimed at a removed path writes nothing.

Any other command that outlives its worktree is refused too. Resolving a project root or its `.cleo/` directory inside a disposed worktree (a task path with no `.git` left, or a `CLEO_WORKTREE_ROOT` that is no longer a worktree or a project) fails with `E_WT_STORE_ROOT_GONE` and creates nothing. This covers store opens, backup snapshots, audit logs, blob stores and the memory bridge. The session-end snapshot worker now runs in the main checkout, without the worktree scope.
