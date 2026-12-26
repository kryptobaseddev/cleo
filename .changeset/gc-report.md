---
id: gc-report
tasks: [T15067]
kind: feat
summary: "cleo gc --report prints one read-only envelope of disk, RAM and stale state, each item with its owner, size and a dry-run-first remedy"
---

`cleo gc --report` shows what a dev machine is holding, in three sections, without
deleting, signalling or writing anything:

- disk: worktrees per project (from the newest `cleo hygiene census` record), CLEO
  temp directories under the system temp roots grouped by prefix, the pnpm store and
  Claude Code transcripts;
- RAM: each agent session's process tree (from `cleo doctor system`) with its
  resident memory, idle signals and the task whose worktree it runs in, plus MCP
  server fan-out;
- stale: sessions `cleo session end --stale <age>` would end (its dry run;
  `--stale` sets the age, default 24h) and worktrees of done or cancelled tasks.

Every item names a read-only command to run first and the command that applies the
fix, or none with the reason when no CLEO command removes it safely (for example a
temp prefix missing from `CLEO_TEMP_PREFIXES`). Size walks stop at a 20 s budget and
mark what they did not finish, and complete sizes are cached per directory (reused for
10 minutes while its mtime is unchanged; each item reports `sizeAgeSec`), which is the
only file the report writes. The RAM total counts each process once. A source that
could not be read is listed in `coverage`.

The orphan-temp doctor check now names `cleo gc temp --dry-run` (it named
`cleo gc --temp`, which does not exist). `cleo doctor --audit-worktrees` now judges the
current project's worktrees against its non-terminal tasks, and its fix is the
`cleo gc worktrees --dry-run --project-hash … --preserve-tasks …` call that previews that
same set; without an active-task set the check only counts directories. A
`cleo gc worktrees --dry-run` that fails closed no longer writes its audit line.
