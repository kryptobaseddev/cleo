---
id: t16366-worker-record-every-start
tasks: [T16366]
kind: feat
summary: Every worker CLEO starts has a stored record and an observable end, without the lead-worker flag
---

A worker CLEO started had a record, a stored end and a mailbox release only with `orchestrate.leadWorker.v1` on. Now `cleo orchestrate spawn-execute` writes the record for every worker; the flag stays off by default and keeps the rest of its meaning. The `SubagentStop` hook therefore fires when the worker ends, not when it starts. The codex, opencode, pi and gemini adapters return their process and report the end of the CLI, with `failed` when it fails. The opencode, pi and gemini workers now run with their own CLEO session instead of the caller's. A worker that completes its own task keeps its record, session and mailbox open until it exits, so its final report is no longer refused. A worker whose task someone else closes gets 60 seconds to store its report before it is ended; the close itself does not wait. When `ps` fails, for example in a macOS sandbox, CLEO no longer takes the worker for gone: it signals nothing and keeps the record and the lease for a later try. Closing a task ends what a worker that is gone left in its process group, also when its record is already closed, but only when every member started between the worker's start and its end; else the group is left alone, because its number may have been used again. A missing CLI fails the start instead of being reported as running.
