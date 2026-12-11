---
id: auto-author-on-review
tasks: [T14814]
kind: fix
summary: A task that reaches review with no recorded author gets one automatically from the PR commit trailers, the branch owner, or the session that requested review
---

When `cleo worktree publish` opens a PR, or on `cleo review request` / `cleo review packet`, a task with no recorded author gets a `task_claimed` audit row naming the delivering session or agent. The source is the PR commits' `Cleo-Agent` / `Cleo-Session` trailers, then the task worktree lock holder, then (review request and publish only) the calling session. The caller's session is never used when it is the named reviewer or has no agent id while a reviewer is named, and `review packet` never uses its caller. This stops verdicts being refused with "no recorded author".
