---
id: worktree-dispose-worker-scratch
tasks: [T14688]
kind: fix
summary: "cleo worktree prune no longer keeps a finished worktree only for a worker report CLEO already ingested in temp/cleo-worker-report.txt"
---

A spawned Orca worker writes its Return Format Contract to
`temp/cleo-worker-report.txt` and passes its path to `worker_done
--report-path`. The ignored `temp/` then kept finished worktrees forever as
"ignored content not in the main checkout: temp".

The disposal engine now treats `temp/` as redundant when it holds nothing
but that one regular file and CLEO holds the same bytes: a worker record for
the checkout stores a report whose sha256 equals the file's (CLEO stores a
report only once it is valid, complete and manifest-backed). This applies
wherever ignored build output is exempt, so the commit proof (HEAD on a
remote or the default branch) still holds. A report CLEO rejected (blocked,
partial, no manifest) or never read keeps the worktree, with the keep reason
"worker report not ingested by CLEO: temp". Any other file, directory or
symlink in `temp/`, and any other ignored non-build file such as `.env`,
still keeps the worktree. `cleo worktree destroy` passes no report digests,
so it still keeps such a worktree (or archives it with `--force`).
