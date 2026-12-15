---
id: saved-gate-abandon-local
tasks: [T14776]
kind: feat
summary: unclaim, complete and done refuse unsaved worktree work unless --abandon-local --reason is given; lease expiry keeps the worktree lock of unsaved work
---

`cleo unclaim`, `cleo complete` and `cleo done` refuse a task whose worktree holds commits no remote has or uncommitted tracked changes (E_UNSAVED_WORK; the fix names `cleo worktree publish`). `--abandon-local --reason "<why>"` overrides it and is audited as `abandon-local`. Lease expiry (gc of dead workers, `session end --stale`) keeps the worktree lock of unsaved work and audits `lock-kept-unsaved`, failing closed when the check errors. Projects with no origin remote and squash-merged work are not gated.
