---
id: branch-task-bindings
tasks: [T14995]
kind: feat
summary: "branches, worktrees, commits and PRs are bound to their task at creation, and cleo doctor bindings checks them"
---

A branch is now bound to its task when it is created, with no extra agent step:
`createWorktree` (`cleo orchestrate spawn`), `cleo worktree adopt` and CLEO's
`post-checkout` hook (`git checkout -b task/T####-*`) record
`git config branch.<name>.cleoTask` (and `cleoSession` from the hook), which git
carries across a rename. The `commit-msg` hook adds a `Cleo-Task:` trailer with the
bound task.

`cleo doctor bindings` lists unbound and mis-bound branches (renamed, reused for a
second task), PRs (retargeted to another task, no task at all, `Closes:` on an epic
or an already-closed task) and worktrees; tasks with several open PRs with each PR's
role; and this project's worktrees with their task and owner session (other
projects under the shared worktree root are excluded; ownerless ones are counted
with their size). It is a dry run: `--apply` sets the unambiguous bindings, each
with its undo command. The pre-merge `cleo/merge-close` status now fails a
`Closes:` line that names an epic or an already-closed task.
