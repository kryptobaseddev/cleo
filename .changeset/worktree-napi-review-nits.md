---
id: worktree-napi-review-nits
tasks: [T14861]
kind: fix
summary: worktree-napi load errors name the rebuild command that runs; the fallback status test is deterministic
---

The loader errors in crates/worktree-napi/index.cjs named the old pnpm dlx @napi-rs/cli@3 build form, which no longer runs; they now name WORKTREE_NAPI_REBUILD_COMMAND. The test-runtime fallback is exported so its status test asserts the fallback on every machine. worktree-napi stays a feature dependency (doctor warning), documented in checkWorktreeNapi.
