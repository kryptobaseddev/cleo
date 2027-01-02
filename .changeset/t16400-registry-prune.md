---
id: t16400-registry-prune
tasks: [T16400]
kind: fix
summary: "Removing one worktree no longer drops the git entries of others whose folder is missing, for example on a disconnected drive."
---

Removing a worktree now drops only its own git entry. While
`worktree.holdRemoval` is on, the daemon no longer runs `git worktree prune`.
The text of the setting now says that a spawn that fails or times out still
removes the worktree it was making, and archives unsaved work first.
