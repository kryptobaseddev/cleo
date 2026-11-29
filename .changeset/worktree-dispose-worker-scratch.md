---
id: worktree-dispose-worker-scratch
tasks: [T14688]
kind: fix
summary: "cleo worktree prune no longer keeps a finished worktree only for the worker scratch report temp/cleo-worker-report.txt"
---

A spawned Orca worker writes its Return Format Contract to
`temp/cleo-worker-report.txt` and hands it to the lead through
`worker_done --report-path`. The ignored `temp/` then kept done, merged
worktrees forever as "ignored content not in the main checkout: temp".

The disposal engine now treats `temp/` as redundant when build output is
exempt (a merged branch) and it holds nothing but that one regular file.
Any other file, directory or symlink in `temp/`, and any other ignored
non-build file such as `.env`, still keeps the worktree.
