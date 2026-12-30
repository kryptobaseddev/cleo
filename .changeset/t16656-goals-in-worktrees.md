---
id: t16656-goals-in-worktrees
tasks: [T16656]
kind: fix
summary: "A goal in a git worktree is stored at each turn end, and `cleo resume`, `cleo goal status --open`, `store`, `resume` and `end` know the goals of every checkout, wherever you call them. When the worktree is gone, `cleo goal resume` brings the goal back with its last stored turn. A copy that died no longer blocks the next one for 90 seconds, and a busy one is named with the time after which it is free. `cleo goal end` ends a paused goal, and one that was quiet for 30 minutes, and records the session that did it. `cleo goal resume --harness` says which harness you are when one was started from the shell of another."
---
