---
id: worktree-require-pushed
tasks: [T14776]
kind: fix
summary: Worktree dispose requires commits to be pushed to a remote when the project has an origin; a commit only on an unpushed local main no longer counts as preserved
---

Worktree dispose requires commits to be pushed to a remote when the project has an origin. A commit integrated only into an unpushed local main no longer counts as preserved. Projects with no remote keep the local-main rule; `requirePushed: false` restores the old rule.
