---
id: t16651-goal-list
tasks: [T16651]
kind: fix
summary: "`cleo goal store <name>` takes every goal that `cleo goal status --open` lists. The same goal text in several sessions of Claude Code or Codex is one entry, with the newest session first and the number of the others; ending it ends all of them. `cleo session start` and `cleo resume` also store goals that are only in the transcript of an ended session, in every git worktree of the project. A stopped goal says why, such as `paused (stalled)`, with the command that continues it. `cleo goal status --text <name>` prints the owner's full words, and `cleo goal status` names a goal whose folder is gone. The hand-over of CLEO Goal 0.15.4 is read too."
---
