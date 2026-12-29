---
id: t16244-runner-slots
tasks: [T16244, T14279]
kind: chore
summary: Pull requests and merges no longer take runner slots for work that does nothing
---

The Worktree Cleanup and Docs Re-ingest workflows are gone: a runner has neither worktrees nor a docs ledger, so they never did anything. A draft no longer builds the repository to parse changesets, and the PR task-line check no longer runs on every push. The merge-close receipt is posted once for a joint pull request, no longer once more for each of its members.
