---
id: t16236-census-removes-first
tasks: [T16236, T16237]
kind: fix
summary: The background census removes finished worktrees again instead of running out of time or stopping at one unreadable record
---

The daily background census measured the size of every worktree on the machine before it removed any, so its three-minute limit ran out before the first removal. It now starts with the current project and removes what is proven safe before it measures anything.

The daily census never removes a worktree without notice. One run announces what it could remove, and `cleo briefing` shows the number, the size, the tasks and the file that lists them with reasons. The next daily run removes only what was announced, after proving each worktree again.

One unreadable worker record also kept every worktree in the project, reported as "worker record probe unavailable". Such a record now keeps only the worktrees it could own: the one of its task, or one its data mentions. A record that names no task still keeps them all, and the reason names it. The exception is an old agent registry entry with no task and no worker data that has been silent for a day; it is not a worker record.
