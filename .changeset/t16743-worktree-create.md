---
id: t16743-worktree-create
tasks: [T16743, T16744]
kind: feat
summary: "cleo worktree create <task> makes a task's worktree at the one known place, and every text names that place"
---

`cleo worktree create <taskId>` makes the worktree and the branch `task/<taskId>` under
`~/Worktrees.noindex/<project>/` and records the task, the maker and, with `--purpose`, what it is
for. `--base` starts from another branch, tag or commit. When the task has a worktree already, the
command names it and makes none.

The always-loaded text, the worker prompt, the skills and the rules name this command and this
place. They still named the folder CLEO used before 10 December; a CI check now fails when a shipped
text and the code differ.
