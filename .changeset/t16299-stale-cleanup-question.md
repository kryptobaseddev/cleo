---
id: t16299-stale-cleanup-question
tasks: [T16299]
kind: fix
summary: "A cleanup question to the owner is checked again before it is shown: worktrees that are gone leave it, one with none left is withdrawn with a reason, the same question is not asked twice, and an answer never covers a worktree made later at the same path"
---

Background cleanup asks before it removes a finished worktree that may hold work. The question now says when and on which device it was measured. `cleo briefing`, `cleo resume`, the lead board, `cleo ask show` and `cleo gc status` look at the worktrees again each time and say which are still there. The next cleanup run withdraws a question with none left, and `cleo ask show` gives the reason. Two projects cleaned up at once no longer overwrite each other's open question, which caused it to be asked twice.
