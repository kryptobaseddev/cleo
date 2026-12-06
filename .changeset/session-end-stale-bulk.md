---
id: session-end-stale-bulk
tasks: [T14708]
kind: feat
summary: "cleo session end --stale <age> bulk-ends idle sessions (dry run by default, --apply to write), keeps their records and takes one backup for the batch"
---

A project with hundreds of abandoned `active` sessions had no safe bulk end:
`cleo session gc` also deletes old ended sessions, so they were ended one at a
time, each with its own backup snapshot. `cleo session end --stale 7d` now
lists every active session idle past the age (`--dry-run`, the default) and
`--apply` marks them `ended`, keeping their records, dropping their terminal
bindings and releasing their worktree locks, with one backup requested for
the whole batch. It never selects the caller's own session, a session active
within the age or the last hour, one holding a live claim lease, one a live
worker pid or agent lease runs, or one bound to a harness still running with
its recorded start time; each kept session is listed with its reason. A write
that fails partway reports the sessions already ended and still takes the
backup.
