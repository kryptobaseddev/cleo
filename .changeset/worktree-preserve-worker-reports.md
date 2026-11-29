---
id: worktree-preserve-worker-reports
tasks: [T14694]
kind: feat
summary: "New cleo worktree preserve-reports stores stray temp/cleo-worker-report.txt files on their tasks so prune can dispose of report-only worktrees"
---

Workers that ran before CLEO stored report digests left
`temp/cleo-worker-report.txt` as the only copy of their report, so
`cleo worktree prune` kept their worktrees with "worker report not ingested
by CLEO: temp".

`cleo worktree preserve-reports` (with `--dry-run`) stores each such report
as a content-addressed blob attachment on the task its worktree is named for,
and reports what it preserved, already held or skipped. It is idempotent and
never deletes anything. The disposal proof then treats the report as
preserved only while the file still hashes to the stored bytes; a report
edited afterwards, or a `temp/` holding anything else, still keeps the
worktree.
