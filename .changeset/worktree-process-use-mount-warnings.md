---
id: worktree-process-use-mount-warnings
tasks: [T14677]
kind: fix
summary: "The taskless-worktree process-use probe no longer treats an lsof warning about an unrelated mount as a failed probe, and its keep reason names the lsof failure"
---

On a Mac with an unreachable Time Machine smbfs mount, lsof prints a mount
warning to stderr on every call. The process-use probe for taskless worktrees
read any stderr as a failed probe, so `cleo worktree prune` and
`cleo worktree destroy --path` kept every taskless worktree. The probe now drops
a complete mount warning proven to concern another device (the rule repair-store
already uses), and still keeps the worktree on any other warning, a failed exit,
a timeout or a missing tool. The keep reason now quotes the lsof warning or exit.
