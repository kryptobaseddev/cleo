---
id: worktree-list-concurrent-proofs
tasks: [T15084]
kind: perf
summary: "cleo worktree list reads its disposal proofs' git status, pnpm store walk and commit proof concurrently, and cleo worktree list --bindings gives path, branch and task without classification"
---

`cleo worktree list` ran each done-task worktree's disposal proof one after
another, and most of each proof was waiting on `git status`, the pnpm store
walk and the commit proof's git calls.

- The listing now reads those answers for every candidate concurrently, at
  most 8 checkouts at a time, then runs each proof unchanged on its own fresh
  reads. Only a dry run accepts reads made ahead; a real disposal reads git
  itself. Nothing is cached between listings. The output is unchanged.
- `cleo worktree list --bindings` returns each worktree's path, branch and
  task only: no task store, no disposal proof, no startup maintenance. The
  Orca launch hook uses it to find a checkout's task.
