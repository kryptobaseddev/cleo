---
id: t15567-named-merge-apply
tasks: [T15567]
kind: perf
summary: Merge cleanup searches for nested repositories only in the named task worktrees. It still checks all worktrees for dependency links before removing anything. Standalone cleanup keeps its full inventory.
---
