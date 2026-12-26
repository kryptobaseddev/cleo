---
id: unsaved-sweep-review-nits
tasks: [T14777]
kind: fix
summary: cleo audit unsaved fails loudly when git worktree list fails, and --all-projects keeps the projects that succeeded
---

A failure of only git worktree list no longer drops every worktree silently: the sweep throws E_UNSAVED_SCAN_FAILED. With --all-projects, a failing project is collected in errors and the other projects' reports are kept; the exit code is 2 when any project failed.
