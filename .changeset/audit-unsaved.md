---
id: audit-unsaved
tasks: [T14777]
kind: feat
summary: cleo audit unsaved is a read-only sweep of unpushed, dirty, stashed, detached and PR-less work, with .cleo/unsaved-ignore and a JSON snapshot
---

`cleo audit unsaved` is a read-only sweep of work that exists only on this machine: unpushed branches, dirty or untracked worktrees, stashes, detached-HEAD commits on no ref, and remote branches with no PR or only a closed-unmerged one (patch-equivalent work skipped via `git cherry`). Each row names the command that saves it; the exit code is 1 when anything is unsaved. `.cleo/unsaved-ignore` hides a row until its expiry; `--json` also writes a `cleo.unsaved.v1` snapshot file.
