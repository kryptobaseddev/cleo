---
"@cleocode/worktree": patch
"@cleocode/contracts": patch
---

fix(T14776): worktree dispose requires commits to be pushed to a remote when the project has an origin. A commit integrated only into an unpushed local main no longer counts as preserved. Projects with no remote keep the local-main rule; `requirePushed: false` restores the old rule.
