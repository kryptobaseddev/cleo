---
id: worker-session-retire-gc-sweep
tasks: [T14690]
kind: fix
summary: "an exited spawned worker's session is orphaned and its worktree locks released; session gc gains --dry-run and --workers and never orphans the caller or a recently active session"
---

A spawned worker that exited without `cleo session end` left its session
`active`. Its worktree task lock is owned by the long-lived lead harness pid,
so the lock never read as dead and the worktree was kept as "in use: task lock
held" forever. When a native worker's exit closes its worker record (its exit
hook, the pid sweep, or a spawn that already ended), CLEO now marks its spawned
session `orphaned` and releases its worktree locks. An Orca worker's session
is retired when CLEO observes its dispatch released, its worker_done report is
ingested, no retry successor shares the session, and the session holds no
claim on the task (an expired claim still keeps it) or the task is closed: a
follow-up dispatch reopened on the same worker reuses the original session,
renews the claim and retries, so it never loses its session or worktree lock.
Nothing runs when the merge sweep releases a claim; `session gc --workers` is
the cleanup path for those sessions.

`cleo session gc` now releases the worktree locks of every session it orphans,
skips the caller's own session and any session active in the last hour, and
takes `--dry-run` (list what it would orphan and remove, write nothing).
`--workers` sweeps only spawned worker sessions whose worker pid and agent
lease are gone and whose Orca dispatches are all released. It never selects a
lead (named by a lead record, spawned for an epic or saga, or the spawner of
other sessions) or a human session, and removes nothing. Neither
takes a backup snapshot per session.
