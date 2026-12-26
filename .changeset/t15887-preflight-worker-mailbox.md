---
id: t15887-preflight-worker-mailbox
tasks: [T15887]
kind: fix
summary: Reject invalid or unheld lead mailboxes before allocating a worker or its worktree.
---

An explicit worker report destination is checked before taking the task claim. A refused resume leaves the existing worker in place. After worktree setup the destination is checked again before the prompt is returned.
