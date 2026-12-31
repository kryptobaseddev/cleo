---
id: t16743-worktree-create
tasks: [T16743, T16744]
kind: feat
summary: "cleo worktree create <task> makes a task's worktree at the one known place, and every text names that place"
---

`cleo worktree create <taskId>` makes the worktree and the branch `task/<taskId>` under
`~/Worktrees.noindex/<project>/` and records the task, the maker and, with `--purpose`, what it is
for. The worktree starts from the default branch of the remote, fetched now. Without a remote or a
network it starts from what this computer has and says which commit that is and how old. `--base`
names another start. When the task has a worktree already, the command names it, says when its base is
another than the one asked for, and makes none. A worktree that a kill left incomplete is refused;
`--finish` completes it.

The always-loaded text, the worker prompt, the skills and the rules name this command and this
place. They still named the folder CLEO used before 10 December; a CI check now fails when a shipped
text and the code differ.
