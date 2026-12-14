---
id: worktree-napi-stale-guard
tasks: [T14861]
kind: fix
summary: "cleo doctor reports a stale worktree-napi addon (no tryLockFile) and names a rebuild command that runs"
---

A worktree-napi addon built before T14491 loads but has no tryLockFile, so
every spawn and worktree lock refused with E_WORKTREE_LOCKED and the error
said only "rebuild crates/worktree-napi". The documented
`pnpm dlx @napi-rs/cli@3 build --release` no longer runs: the CLI package has
two binaries and pnpm asks which one.

- `cleo doctor` has a `worktree-napi` dependency check. A loaded addon missing
  any required binding is unhealthy and its suggested fix is the rebuild command.
- @cleocode/worktree exports `WORKTREE_NAPI_REBUILD_COMMAND` (pinned to the same
  @napi-rs/cli as the cant build, writes only the gitignored .node) and
  `worktreeNapiStatus()`. The tryLockFile and repo-local loader errors name it.
