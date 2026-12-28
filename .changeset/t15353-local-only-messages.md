---
id: t15353-local-only-messages
tasks: [T15353]
kind: fix
summary: In a git repository without a remote, CLEO names the local merge and review instead of a PR or a push.
---

`cleo done --plan` and `cleo complete` told a project without a remote to land its branch through a PR. They now name the local merge, `cleo review packet local` and `cleo review verdict local`. Spawned workers in such a repository are no longer told to run `cleo worktree publish`, and `cleo audit unsaved` no longer suggests a push there.
