---
"@cleocode/core": minor
"@cleocode/cleo": minor
"@cleocode/contracts": minor
"@cleocode/worktree": minor
---

T14776 saved gate: `cleo unclaim`, `cleo complete` and `cleo done` refuse a task whose worktree holds commits no remote has or uncommitted tracked changes (E_UNSAVED_WORK, fix names `cleo worktree publish`). `--abandon-local --reason "<why>"` overrides it and is audited as `abandon-local`. Lease expiry (gc of dead workers, `session end --stale`) keeps the worktree lock of unsaved work and audits `lock-kept-unsaved`, failing closed when the check itself errors. Projects with no origin remote and squash-merged work are not gated.
