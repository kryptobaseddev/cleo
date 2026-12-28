---
id: t15347-merged-worktree-output
tasks: [T15347, T15729]
kind: fix
summary: Rebuildable output, audit logs and unread worker reports no longer keep a merged worktree
---

A merged worktree used to stay on disk because of ignored files that can be rebuilt. Cleanup now accepts a cargo `target/` with cargo's own tag, a `*.node` addon beside a `Cargo.toml`, a `.svelte-kit/` beside its config, and `.cleo/cache`. The audit log names what was dropped.

The worktree and merge-attribution audit logs are copied into the main checkout before removal. The background census stores unread reports of finished workers on their tasks, and it now cleans up merged worktrees that hold only such content.

Anything else in an ignored folder still keeps the worktree, and the reason names it. A differing audit secret also keeps it. `cleo worktree destroy --force` no longer writes that secret into its archive.
