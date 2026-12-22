---
id: t15505-sweep-retired-worktree
tasks: [T15505]
kind: fix
summary: A merge sweep started from a worktree no longer recreates that worktree after it is disposed
---

A sweep started from a worker shell now runs and records its state in the main checkout. Before, a detached sweep could outlive its worktree and leave a stray `.cleo/cleo.db` and `merge-sweep.json` at the disposed path, and the next provisioning there failed with `E_WORKTREE_INVALID`. A sweep aimed at a removed path writes nothing.
