---
id: t15351-census-removes-first
tasks: [T15351]
kind: fix
summary: The background census removes finished worktrees again instead of running out of time or stopping at old agent rows
---

The daily background census measured the size of every worktree on the machine before it removed any, so its three-minute limit ran out before the first removal. It now starts with the current project and removes what is proven safe before it measures anything.

An old entry in the agent registry that was never closed also kept every worktree in the project, reported as "worker record probe unavailable". Such an entry no longer counts once it has been silent for a day and names no worktree. Damaged records and recent entries still stop the cleanup, and the proof before each removal is unchanged.
